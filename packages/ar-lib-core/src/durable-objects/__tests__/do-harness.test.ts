/**
 * The Durable Object harness itself (PR A0 step 5): every capability the authority tests rely on
 * behaves as the platform does (or as the stated simulation of it).
 */
import { afterEach, describe, expect, it } from 'vitest';
import {
  AccountEpochWorld,
  DoHarness,
  HarnessStorage,
  LegacyCodeStore,
  RevocationWorld,
  SimClock,
  oldAdminAgentWorker,
  oldMintingWorker,
  oldProducerWorker,
  oldTokenWorker,
  rotatorStub,
  rpcMethodNotImplemented,
  sessionStoreStub,
} from './do-harness';
import { classifyDoCallFailure } from '../../utils/do-capability';

const NOW = 1_800_000_000_000;

describe('HarnessStorage transactions', () => {
  it('commits writes and the alarm together, and copies values (structuredClone)', async () => {
    const storage = new HarnessStorage();
    const value = { n: 1 };
    await storage.transaction(async (txn) => {
      await txn.put('k', value);
      await txn.setAlarm(100);
    });
    value.n = 2;
    expect(await storage.get('k')).toEqual({ n: 1 });
    expect(await storage.getAlarm()).toBe(100);
    const read = (await storage.get<{ n: number }>('k')) as { n: number };
    read.n = 3;
    expect(await storage.get('k')).toEqual({ n: 1 });
  });

  it('a throw rolls back both the writes and the alarm', async () => {
    const storage = new HarnessStorage();
    await storage.setAlarm(50);
    await expect(
      storage.transaction(async (txn) => {
        await txn.put('k', 1);
        await txn.setAlarm(10);
        throw new Error('boom');
      })
    ).rejects.toThrow('boom');
    expect(await storage.get('k')).toBeUndefined();
    expect(await storage.getAlarm()).toBe(50);
  });

  it('rollback() discards the callback effects without an error', async () => {
    const storage = new HarnessStorage();
    const result = await storage.transaction(async (txn) => {
      await txn.put('k', 1);
      await txn.setAlarm(10);
      txn.rollback();
      return 'done';
    });
    expect(result).toBe('done');
    expect(await storage.get('k')).toBeUndefined();
    expect(await storage.getAlarm()).toBeNull();
  });

  it('re-run injection runs the callback twice from the same snapshot', async () => {
    const storage = new HarnessStorage();
    await storage.put('counter', 0);
    storage.injectCallbackRerun();
    let runs = 0;
    await storage.transaction(async (txn) => {
      runs += 1;
      const current = (await txn.get<number>('counter')) ?? 0;
      await txn.put('counter', current + 1);
    });
    expect(runs).toBe(2);
    expect(await storage.get('counter')).toBe(1);
    expect(storage.transactionRuns).toEqual([2]);
  });

  it('records external calls made inside a callback, not outside', async () => {
    const storage = new HarnessStorage();
    storage.noteExternalCall('outside');
    await storage.transaction(async () => {
      storage.noteExternalCall('inside');
    });
    expect(storage.externalCallsInTransaction).toEqual(['inside']);
  });

  it('injects synchronous and asynchronous setAlarm failures inside and outside transactions', async () => {
    const storage = new HarnessStorage();
    storage.failNext('setAlarm', 'sync', { inTransaction: false });
    expect(() => storage.setAlarm(1)).toThrow('injected setAlarm failure');

    storage.failNext('setAlarm', 'async', { inTransaction: false });
    await expect(storage.setAlarm(1)).rejects.toThrow('injected setAlarm failure');

    storage.failNext('setAlarm', 'sync', { inTransaction: true });
    await storage.setAlarm(5); // outside: not taken
    await expect(
      storage.transaction(async (txn) => {
        await txn.put('k', 1);
        await txn.setAlarm(1);
      })
    ).rejects.toThrow('injected setAlarm failure');
    expect(await storage.get('k')).toBeUndefined();
    expect(await storage.getAlarm()).toBe(5);
  });

  it('injects put and scan failures', async () => {
    const storage = new HarnessStorage();
    storage.failNext('put', 'async', { key: 'a' });
    await storage.put('b', 1);
    await expect(storage.put('a', 1)).rejects.toThrow('injected put failure');
    storage.failNext('list');
    await expect(storage.list()).rejects.toThrow('injected list failure');
    expect([...(await storage.list()).keys()]).toEqual(['b']);
  });

  it('keeps one alarm: setAlarm overrides, deleteAlarm clears', async () => {
    const storage = new HarnessStorage();
    await storage.setAlarm(10);
    await storage.setAlarm(20);
    expect(await storage.getAlarm()).toBe(20);
    await storage.deleteAlarm();
    expect(await storage.getAlarm()).toBeNull();
  });
});

class AlarmProbe {
  readonly events: string[];
  constructor(
    readonly state: DurableObjectState,
    log: string[]
  ) {
    this.events = log;
    log.push('constructor');
    void state.blockConcurrencyWhile(async () => {
      log.push('initialize');
    });
  }
  async alarm(): Promise<void> {
    this.events.push('alarm');
  }
}

describe('DoHarness lifecycle and alarm delivery', () => {
  let clock: SimClock;
  afterEach(() => clock.restore());

  it('cold delivery runs the constructor before alarm(); storage and alarm survive eviction', async () => {
    clock = new SimClock(NOW);
    const log: string[] = [];
    const harness = new DoHarness((state) => new AlarmProbe(state, log), {});
    await harness.ready();
    await harness.storage.put('kept', true);
    await harness.storage.setAlarm(NOW + 1_000);
    harness.evict();
    expect(harness.isResident).toBe(false);

    expect(await harness.deliverDueAlarms()).toBe(0); // not due yet
    await clock.advance(1_000);
    expect(await harness.deliverDueAlarms()).toBe(1);
    expect(log).toEqual(['constructor', 'initialize', 'constructor', 'initialize', 'alarm']);
    expect(await harness.storage.get('kept')).toBe(true);
    expect(await harness.storage.getAlarm()).toBeNull();
    expect(harness.constructions).toBe(2);
  });

  it('duplicate, delayed and withheld delivery', async () => {
    clock = new SimClock(NOW);
    const log: string[] = [];
    const harness = new DoHarness((state) => new AlarmProbe(state, log), {});
    await harness.ready();

    await harness.storage.setAlarm(NOW);
    expect(await harness.deliverDueAlarms({ duplicate: true })).toBe(2);

    harness.delivery = { kind: 'withheld' };
    await harness.storage.setAlarm(NOW);
    await clock.advance(3_600_000);
    expect(await harness.deliverDueAlarms()).toBe(0);
    expect(await harness.storage.getAlarm()).toBe(NOW);

    harness.delivery = { kind: 'delayed', ms: 120_000 };
    await harness.storage.setAlarm(clock.now());
    await clock.advance(119_000);
    expect(await harness.deliverDueAlarms()).toBe(0);
    await clock.advance(1_000);
    expect(await harness.deliverDueAlarms()).toBe(1);
    expect(log.filter((event) => event === 'alarm')).toHaveLength(3);
  });
});

describe('RevocationWorld', () => {
  let clock: SimClock;
  afterEach(() => clock.restore());

  const revoke = (world: RevocationWorld, jti: string, ttl: number) =>
    world
      .namespace()
      .get({ name: 'shard' })
      .fetch('http://internal/revoke', { method: 'POST', body: JSON.stringify({ jti, ttl }) })
      .then((response) => response.json<Record<string, unknown>>());

  it('legacy objects overwrite and answer without semantics; monotonic ones keep the max', async () => {
    clock = new SimClock(NOW);
    const legacy = new RevocationWorld('legacy');
    expect(await revoke(legacy, 'j', 86_400)).toEqual({ success: true });
    await revoke(legacy, 'j', 60);
    expect(legacy.markers.get('j')!.expiresAt).toBe(NOW + 60_000);

    const monotonic = new RevocationWorld('monotonic');
    expect(await revoke(monotonic, 'j', 86_400)).toEqual({
      success: true,
      semantics: 'max-expiry-v1',
      expiresAt: NOW + 86_400_000,
    });
    monotonic.legacyWrite('j', 60);
    expect(monotonic.markers.get('j')!.expiresAt).toBe(NOW + 86_400_000);
  });

  it('samples isRevoked per simulated second', async () => {
    clock = new SimClock(NOW);
    const world = new RevocationWorld();
    await revoke(world, 'j', 3);
    expect(world.sample('j', NOW, NOW + 4_000)).toEqual([true, true, true, false, false]);
  });

  it('deployment switch: immediate moves every object at one instant, deferred per object', async () => {
    clock = new SimClock(NOW);
    const immediate = new RevocationWorld('legacy');
    immediate.deploy('immediate', NOW + 10);
    expect(immediate.codeOf('a', NOW + 9)).toBe('legacy');
    expect(immediate.codeOf('a', NOW + 10)).toBe('monotonic');
    expect(immediate.codeOf('b', NOW + 10)).toBe('monotonic');

    const deferred = new RevocationWorld('legacy');
    deferred.deploy('deferred', NOW, (object) => (object === 'a' ? 1_000 : 900_000));
    expect(deferred.codeOf('a', NOW + 999)).toBe('legacy');
    expect(deferred.codeOf('a', NOW + 1_000)).toBe('monotonic');
    expect(deferred.codeOf('b', NOW + 299_999)).toBe('legacy'); // capped at 300 s
    expect(deferred.codeOf('b', NOW + 300_000)).toBe('monotonic');
  });

  it('failure and withheld responses', async () => {
    clock = new SimClock(NOW);
    const world = new RevocationWorld();
    world.failNext();
    const stub = world.namespace().get({ name: 'shard' });
    const failed = await stub.fetch('http://internal/revoke', {
      method: 'POST',
      body: JSON.stringify({ jti: 'j', ttl: 1 }),
    });
    expect(failed.status).toBe(503);
    world.hang();
    let settled = false;
    void stub
      .fetch('http://internal/revoke', {
        method: 'POST',
        body: JSON.stringify({ jti: 'j', ttl: 1 }),
      })
      .then(() => {
        settled = true;
      });
    await clock.advance(10_000);
    expect(settled).toBe(false);
  });
});

describe('old and new stubs', () => {
  it('old stubs lack the A0 methods (classified unsupported) and drop new arguments', async () => {
    const oldRotator = rotatorStub('old');
    await expect(oldRotator.settleFamilyObligationRpc({ firstJti: 'f' })).rejects.toSatisfy(
      (error: unknown) => classifyDoCallFailure(error) === 'unsupported'
    );
    expect(
      await oldRotator.createFamilyRpc({ userId: 'u', jti: 'f', bound: { kind: 'bound', ms: 5 } })
    ).toEqual({ success: true });
    expect(oldRotator.families.get('u')!.revocationBoundAtMs).toBeUndefined();

    const newRotator = rotatorStub('new');
    expect(
      await newRotator.createFamilyRpc({ userId: 'u', jti: 'f', bound: { kind: 'bound', ms: 5 } })
    ).toMatchObject({ revocationBoundAtMs: 5, boundSource: 'supplied' });
    expect(await newRotator.settleFamilyObligationRpc({ firstJti: 'f' })).toEqual({
      v: 1,
      outcome: 'revoked',
    });

    const epochs = new AccountEpochWorld();
    epochs.code = 'old';
    const stub = epochs.namespace().get({ name: 'x' });
    await expect(
      stub.reserveGrantBoundRpc('t' as never, 'u' as never, 1 as never)
    ).rejects.toSatisfy((error: unknown) => classifyDoCallFailure(error) === 'unsupported');

    const oldSessions = sessionStoreStub('old', () => 7);
    expect(
      await oldSessions.createSessionRpc('u', 60, undefined, { kind: 'derived', boundMs: 3 })
    ).toEqual({ id: 'session-u-0', userId: 'u', revocationBoundAtMs: 7 });
    const newSessions = sessionStoreStub('new');
    expect(
      await newSessions.createSessionRpc('u', 60, undefined, { kind: 'derived', boundMs: 3 })
    ).toMatchObject({ revocationBoundAtMs: 3, boundContract: 'v1' });

    expect(classifyDoCallFailure(rpcMethodNotImplemented('x'))).toBe('unsupported');
    expect(classifyDoCallFailure(new Error('network'))).toBe('failure');
  });

  it('LegacyCodeStore runs the pre-A0 semantics and lacks authorityInfoRpc', async () => {
    const clock = new SimClock(NOW);
    try {
      const storage = new HarnessStorage();
      const legacy = new LegacyCodeStore(storage);
      expect(
        await legacy.storeCodeRpc({
          code: 'c',
          tenantId: 't',
          clientId: 'cl',
          userId: 'u',
          bound: { kind: 'bound', ms: 1 },
        })
      ).toEqual({ success: true, expiresAt: NOW + 60_000 });
      expect(await storage.get('code:c')).not.toHaveProperty('bound');
      await legacy.consumeCodeRpc({ code: 'c', tenantId: 't', clientId: 'cl' });
      expect(await legacy.consumeCodeRpc({ code: 'c', tenantId: 't', clientId: 'cl' })).toEqual({
        userId: 'u',
        replayAttack: { accessTokenJti: undefined, refreshTokenJti: undefined },
      });
      expect(await legacy.registerIssuedTokensRpc('c', 'at')).toBe(false);
      await expect(legacy.authorityInfoRpc()).rejects.toSatisfy(
        (error: unknown) => classifyDoCallFailure(error) === 'unsupported'
      );
    } finally {
      clock.restore();
    }
  });
});

describe('old Worker drivers', () => {
  it('old /token writes its own 3,600 s marker on a replay; old admin agent the current TTL', async () => {
    const clock = new SimClock(NOW);
    try {
      const storage = new HarnessStorage();
      const legacy = new LegacyCodeStore(storage);
      const world = new RevocationWorld();
      const token = oldTokenWorker(legacy, world, { tenantId: 't', clientId: 'cl' });
      await legacy.storeCodeRpc({ code: 'c', tenantId: 't', clientId: 'cl', userId: 'u' });
      expect(await token.redeem('c', { accessTokenJti: 'at', refreshTokenJti: 'rt' })).toEqual({
        kind: 'issued',
        accessTokenJti: 'at',
        refreshTokenJti: 'rt',
      });
      expect(await token.redeem('c', { accessTokenJti: 'at2' })).toEqual({
        kind: 'replay',
        revoked: ['at', 'rt'],
      });
      expect(world.markers.get('at')!.expiresAt).toBe(NOW + 3_600_000);

      let ttl = 900;
      const agent = oldAdminAgentWorker(legacy, world, {
        tenantId: 't',
        clientId: 'cl',
        currentTtlSeconds: () => ttl,
      });
      await legacy.storeCodeRpc({
        code: 'a',
        tenantId: 't',
        clientId: 'cl',
        userId: 'admin',
        authorizationServer: 'admin_agent',
        subjectType: 'admin_user',
      });
      await agent.redeem('a', { accessTokenJti: 'agent-at', refreshTokenJti: 'agent-rt' });
      ttl = 60;
      await agent.redeem('a', { accessTokenJti: 'agent-at-2', refreshTokenJti: 'agent-rt-2' });
      expect(world.markers.get('agent-at')!.expiresAt).toBe(NOW + 60_000);

      const producer = oldProducerWorker(legacy);
      await producer.storeCode({
        code: 'p',
        tenantId: 't',
        clientId: 'cl',
        redirectUri: 'https://app.example.com/cb',
        userId: 'u',
        scope: 'openid',
        bound: { kind: 'bound', ms: 9 },
      });
      expect(await storage.get('code:p')).not.toHaveProperty('bound');

      const minter = oldMintingWorker();
      expect(minter.mintAccessToken({ jti: 'm', sub: 'u', iat: 1 }).header).toEqual({
        alg: 'RS256',
        kid: 'k1',
        typ: 'at+jwt',
      });
      const rotator = rotatorStub('new');
      expect(await minter.createFamily(rotator, { userId: 'u', jti: 'f' })).toMatchObject({
        revocationBoundAtMs: null,
      });
    } finally {
      clock.restore();
    }
  });
});
