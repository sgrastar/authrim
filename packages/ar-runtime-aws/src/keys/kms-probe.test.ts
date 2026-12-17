// The signing-key KMS probe: it opens the stored data key through the data key port on every
// uncached call (even while the key runtime ports serve a warm state), bounds the call, wipes the
// plaintext, caches a success longer than a failure and shares one call between concurrent probes.
// A fake store and a fake data key port stand in for PostgreSQL and KMS.
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  sealKeyManagerState,
  type KeyManagerStateEnvelope,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import { initializeOidcKeyState } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-operations';
import type { KeyManagerTenantBackupSnapshot } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-portability';
import { createAwsKeyRuntimePorts } from './key-runtime-ports';
import type { KeyStateStore, StoredKeyState } from './key-state-store';
import type { AbortableKeyStateDataKeyPort } from './kms-data-keys';
import { createKmsProbe } from './kms-probe';

const NOW = 1_800_000_000_000;
type UnwrapInput = Parameters<AbortableKeyStateDataKeyPort['unwrapDataKey']>[0];

/** Data keys held in memory; `failure` makes every unwrap fail (KMS no longer reachable). */
function fakeKms() {
  const wrappedKeys = new Map<string, { key: Uint8Array; context: string }>();
  const state = {
    failure: null as Error | null,
    unwrapCalls: [] as UnwrapInput[],
    returned: [] as Uint8Array[],
    unwrap: null as null | ((input: UnwrapInput, key: Uint8Array) => Promise<Uint8Array>),
  };
  const port: AbortableKeyStateDataKeyPort = {
    async generateDataKey(context) {
      const key = crypto.getRandomValues(new Uint8Array(32));
      const wrapped = btoa(crypto.randomUUID());
      wrappedKeys.set(wrapped, { key: key.slice(), context: JSON.stringify(context) });
      return { plaintext: key, wrapped, keyId: 'memory-key' };
    },
    async unwrapDataKey(input) {
      state.unwrapCalls.push(input);
      if (state.failure) throw state.failure;
      const entry = wrappedKeys.get(input.wrapped);
      if (!entry || input.keyId !== 'memory-key' || entry.context !== JSON.stringify(input.context))
        throw new Error('unwrap_refused');
      const key = entry.key.slice();
      state.returned.push(key);
      return state.unwrap ? state.unwrap(input, key) : key;
    },
  };
  return { port, state };
}

let initial: KeyManagerTenantBackupSnapshot;
beforeAll(async () => {
  initial = (await initializeOidcKeyState({ now: NOW })).snapshot;
}, 60_000);

async function sealedRow(
  dataKeys: AbortableKeyStateDataKeyPort,
  tenantId: string
): Promise<StoredKeyState & { envelope: KeyManagerStateEnvelope }> {
  const envelope = await sealKeyManagerState({ tenantId, snapshot: initial, dataKeys });
  return { envelope, revision: envelope.revision };
}

function storeOf(rows: Map<string, StoredKeyState>) {
  return {
    read: vi.fn(async (tenantId: string) => rows.get(tenantId) ?? null),
    statementsForWrite: () => {
      throw new Error('not used');
    },
  } satisfies KeyStateStore;
}

function clock(start = NOW) {
  let current = start;
  return {
    now: () => current,
    advance: (ms: number) => {
      current += ms;
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
});

describe('createKmsProbe', () => {
  it('unwraps the stored data key under the envelope context and wipes the plaintext', async () => {
    const kms = fakeKms();
    const row = await sealedRow(kms.port, 'default');
    const store = storeOf(new Map([['default', row]]));
    const probe = createKmsProbe({ store, dataKeys: kms.port });
    await expect(probe.probe('default')).resolves.toBeUndefined();
    expect(kms.state.unwrapCalls).toHaveLength(1);
    expect(kms.state.unwrapCalls[0]).toMatchObject({
      wrapped: row.envelope.wrappedDataKey,
      keyId: 'memory-key',
      context: { purpose: 'authrim-key-manager-state', tenant: 'default' },
    });
    expect(kms.state.unwrapCalls[0].signal).toBeInstanceOf(AbortSignal);
    expect(kms.state.returned).toHaveLength(1);
    expect(kms.state.returned[0].every((byte) => byte === 0)).toBe(true);
  });

  it('fails while the runtime ports still serve a warm opened state', async () => {
    const kms = fakeKms();
    const store = storeOf(new Map([['default', await sealedRow(kms.port, 'default')]]));
    const ports = createAwsKeyRuntimePorts({ store, dataKeys: kms.port, cacheTtlMs: 600_000 });
    await expect(
      ports.getSigningKey({ tenantId: 'default', algorithm: 'RS256' })
    ).resolves.toBeTruthy();
    const probe = createKmsProbe({ store, dataKeys: kms.port });
    // KMS becomes unreachable (for example the endpoint security group was removed).
    kms.state.failure = new Error('connect ETIMEDOUT');
    await expect(probe.probe('default')).rejects.toThrow('signing_keys_unavailable');
    // The warm path never asks KMS, so it keeps serving: only the probe sees the outage.
    await expect(
      ports.getSigningKey({ tenantId: 'default', algorithm: 'RS256' })
    ).resolves.toBeTruthy();
    expect(kms.state.unwrapCalls).toHaveLength(2);
  });

  it('caches a success for 30 seconds by default, then asks KMS again', async () => {
    const kms = fakeKms();
    const store = storeOf(new Map([['default', await sealedRow(kms.port, 'default')]]));
    const time = clock();
    const probe = createKmsProbe({ store, dataKeys: kms.port, now: time.now });
    await probe.probe('default');
    time.advance(29_999);
    await probe.probe('default');
    expect(kms.state.unwrapCalls).toHaveLength(1);
    expect(store.read).toHaveBeenCalledTimes(1);
    time.advance(1);
    await probe.probe('default');
    expect(kms.state.unwrapCalls).toHaveLength(2);
  });

  it('caches a failure for 5 seconds by default and recovers afterwards', async () => {
    const kms = fakeKms();
    const store = storeOf(new Map([['default', await sealedRow(kms.port, 'default')]]));
    const time = clock();
    const probe = createKmsProbe({ store, dataKeys: kms.port, now: time.now });
    kms.state.failure = new Error('kms_down');
    await expect(probe.probe('default')).rejects.toThrow('signing_keys_unavailable');
    kms.state.failure = null;
    time.advance(4_999);
    await expect(probe.probe('default')).rejects.toThrow('signing_keys_unavailable');
    expect(kms.state.unwrapCalls).toHaveLength(1);
    time.advance(1);
    await expect(probe.probe('default')).resolves.toBeUndefined();
    expect(kms.state.unwrapCalls).toHaveLength(2);
  });

  it('takes its timeout and cache lifetimes from the options', async () => {
    const kms = fakeKms();
    const store = storeOf(new Map([['default', await sealedRow(kms.port, 'default')]]));
    const time = clock();
    const probe = createKmsProbe({
      store,
      dataKeys: kms.port,
      successTtlMs: 1_000,
      failureTtlMs: 100,
      now: time.now,
    });
    await probe.probe('default');
    time.advance(1_000);
    await probe.probe('default');
    expect(kms.state.unwrapCalls).toHaveLength(2);
    expect(() => createKmsProbe({ store, dataKeys: kms.port, timeoutMs: 0 })).toThrow(
      'kms_probe_timeout_invalid'
    );
    expect(() => createKmsProbe({ store, dataKeys: kms.port, successTtlMs: -1 })).toThrow(
      'kms_probe_ttl_invalid'
    );
  });

  it('fails when the tenant has no row, and does not call KMS', async () => {
    const kms = fakeKms();
    const store = storeOf(new Map());
    const probe = createKmsProbe({ store, dataKeys: kms.port });
    await expect(probe.probe('default')).rejects.toThrow('signing_keys_unavailable');
    expect(kms.state.unwrapCalls).toHaveLength(0);
  });

  it('fails for a row that disagrees with its envelope or belongs to another tenant', async () => {
    const kms = fakeKms();
    const good = await sealedRow(kms.port, 'default');
    const rows = new Map<string, StoredKeyState>([
      ['revision', { envelope: good.envelope, revision: good.revision + 1 }],
      ['other', good],
      ['garbage', { envelope: { kind: 'nope' }, revision: 1 }],
    ]);
    const probe = createKmsProbe({ store: storeOf(rows), dataKeys: kms.port });
    for (const tenant of ['revision', 'other', 'garbage'])
      await expect(probe.probe(tenant)).rejects.toThrow('signing_keys_unavailable');
    expect(kms.state.unwrapCalls).toHaveLength(0);
  });

  it('gives up after 2 seconds, aborts the call and wipes a key that arrives late', async () => {
    vi.useFakeTimers();
    const kms = fakeKms();
    const store = storeOf(new Map([['default', await sealedRow(kms.port, 'default')]]));
    let release: (() => void) | undefined;
    // A call that ignores the abort signal and answers only after the limit.
    kms.state.unwrap = (_input, key) =>
      new Promise((resolve) => {
        release = () => resolve(key);
      });
    const probe = createKmsProbe({ store, dataKeys: kms.port });
    const outcome = probe.probe('default').then(
      () => 'ok',
      (error: Error) => error.message
    );
    await vi.advanceTimersByTimeAsync(1_999);
    expect(kms.state.unwrapCalls[0].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(outcome).resolves.toBe('signing_keys_unavailable');
    expect(kms.state.unwrapCalls[0].signal?.aborted).toBe(true);
    release?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(kms.state.returned[0].every((byte) => byte === 0)).toBe(true);
  });

  it('wipes the key of a port that resolves in a microtask right after the abort', async () => {
    vi.useFakeTimers();
    const kms = fakeKms();
    const store = storeOf(new Map([['default', await sealedRow(kms.port, 'default')]]));
    kms.state.unwrap = (input, key) =>
      new Promise((resolve) => {
        input.signal?.addEventListener('abort', () => queueMicrotask(() => resolve(key)));
      });
    const probe = createKmsProbe({ store, dataKeys: kms.port });
    const outcome = probe.probe('default').then(
      () => 'ok',
      (error: Error) => error.message
    );
    await vi.advanceTimersByTimeAsync(2_000);
    await expect(outcome).resolves.toBe('signing_keys_unavailable');
    expect(kms.state.returned).toHaveLength(1);
    expect(kms.state.returned[0].every((byte) => byte === 0)).toBe(true);
  });

  it('bounds the read of the stored row too: a read that never settles fails, is cached and frees the shared call', async () => {
    vi.useFakeTimers();
    const kms = fakeKms();
    const row = await sealedRow(kms.port, 'default');
    const clockOf = clock();
    let hang = true;
    const store = {
      read: vi.fn((): Promise<StoredKeyState | null> => {
        if (hang) return new Promise(() => undefined);
        return Promise.resolve(row);
      }),
      statementsForWrite: () => {
        throw new Error('not used');
      },
    } satisfies KeyStateStore;
    const probe = createKmsProbe({ store, dataKeys: kms.port, now: clockOf.now });
    const first = probe.probe('default').then(
      () => 'ok',
      (error: Error) => error.message
    );
    const concurrent = probe.probe('default').then(
      () => 'ok',
      (error: Error) => error.message
    );
    await vi.advanceTimersByTimeAsync(1_999);
    expect(store.read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(first).resolves.toBe('signing_keys_unavailable');
    await expect(concurrent).resolves.toBe('signing_keys_unavailable');
    expect(kms.state.unwrapCalls).toHaveLength(0);
    // The failure is remembered for the failure lifetime without another read.
    await expect(probe.probe('default')).rejects.toThrow('signing_keys_unavailable');
    expect(store.read).toHaveBeenCalledTimes(1);
    // Afterwards the hung read does not pin later probes: a new call is made.
    clockOf.advance(5_000);
    hang = false;
    await expect(probe.probe('default')).resolves.toBeUndefined();
    expect(store.read).toHaveBeenCalledTimes(2);
  });

  it('shares one call between concurrent probes of a tenant', async () => {
    const kms = fakeKms();
    const store = storeOf(new Map([['default', await sealedRow(kms.port, 'default')]]));
    let release: (() => void) | undefined;
    kms.state.unwrap = (_input, key) =>
      new Promise((resolve) => {
        release = () => resolve(key);
      });
    const probe = createKmsProbe({ store, dataKeys: kms.port });
    const all = Promise.all([
      probe.probe('default'),
      probe.probe('default'),
      probe.probe('default'),
    ]);
    await vi.waitFor(() => expect(kms.state.unwrapCalls).toHaveLength(1));
    release?.();
    await all;
    expect(kms.state.unwrapCalls).toHaveLength(1);
    expect(store.read).toHaveBeenCalledTimes(1);
  });

  it('keeps results of different tenants apart', async () => {
    const kms = fakeKms();
    const store = storeOf(
      new Map([
        ['a', await sealedRow(kms.port, 'a')],
        ['b', await sealedRow(kms.port, 'b')],
      ])
    );
    const probe = createKmsProbe({ store, dataKeys: kms.port });
    await probe.probe('a');
    await probe.probe('b');
    expect(kms.state.unwrapCalls.map((call) => call.context.tenant)).toEqual(['a', 'b']);
  });
});
