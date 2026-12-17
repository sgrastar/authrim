// The AWS key runtime ports' loader: per-tenant cache of the opened state, revalidation after the
// TTL without a KMS call while the row is unchanged, one unwrap per new revision, fail-closed
// handling of a row that disagrees with its envelope, shared in-flight loads and the LRU bound.
// A fake store and an in-memory data key port stand in for PostgreSQL and KMS.
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  sealKeyManagerState,
  type KeyManagerStateEnvelope,
  type KeyStateDataKeyPort,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-envelope';
import {
  initializeOidcKeyState,
  rotateOidcKeys,
} from '@authrim/ar-lib-core/services/tenant-portability/key-manager-state-operations';
import type { KeyManagerTenantBackupSnapshot } from '@authrim/ar-lib-core/services/tenant-portability/key-manager-portability';
import {
  createAwsKeyRuntimePorts,
  KeyStateRegressionError,
  withoutRequestObjectEncryptionKeys,
} from './key-runtime-ports';
import type { KeyStateStore, StoredKeyState } from './key-state-store';

function memoryDataKeys(): KeyStateDataKeyPort & { unwraps: () => number } {
  const wrappedKeys = new Map<string, { key: Uint8Array; context: string }>();
  let unwraps = 0;
  return {
    async generateDataKey(context) {
      const key = crypto.getRandomValues(new Uint8Array(32));
      const wrapped = btoa(crypto.randomUUID());
      wrappedKeys.set(wrapped, { key: key.slice(), context: JSON.stringify(context) });
      return { plaintext: key, wrapped, keyId: 'memory-key' };
    },
    async unwrapDataKey({ wrapped, keyId, context }) {
      unwraps += 1;
      const entry = wrappedKeys.get(wrapped);
      if (!entry || keyId !== 'memory-key' || entry.context !== JSON.stringify(context))
        throw new Error('unwrap_refused');
      return entry.key.slice();
    },
    unwraps: () => unwraps,
  };
}

const NOW = 1_800_000_000_000;
let initial: KeyManagerTenantBackupSnapshot;
let rotated: KeyManagerTenantBackupSnapshot;

beforeAll(async () => {
  initial = (await initializeOidcKeyState({ now: NOW })).snapshot;
  rotated = (await rotateOidcKeys({ now: NOW + 1000, snapshot: initial, mode: 'routine' }))
    .snapshot;
}, 60_000);

function storeOf(rows: Map<string, StoredKeyState>): KeyStateStore & {
  read: ReturnType<typeof vi.fn>;
} {
  return {
    read: vi.fn(async (tenantId: string) => rows.get(tenantId) ?? null),
    statementsForWrite: () => {
      throw new Error('not used');
    },
  };
}

async function row(
  dataKeys: KeyStateDataKeyPort,
  tenantId: string,
  snapshot: KeyManagerTenantBackupSnapshot
): Promise<StoredKeyState & { envelope: KeyManagerStateEnvelope }> {
  const envelope = await sealKeyManagerState({ tenantId, snapshot, dataKeys });
  return { envelope, revision: envelope.revision };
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

describe('createAwsKeyRuntimePorts', () => {
  it('serves from memory within the TTL without reading the row again', async () => {
    const dataKeys = memoryDataKeys();
    const rows = new Map([['t1', await row(dataKeys, 't1', initial)]]);
    const store = storeOf(rows);
    const time = clock();
    const ports = createAwsKeyRuntimePorts({ store, dataKeys, cacheTtlMs: 30_000, now: time.now });
    const first = await ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' });
    time.advance(29_999);
    const second = await ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' });
    expect(first?.kid).toBe(initial.rsa.activeKeyId);
    expect(second).toEqual(first);
    expect(first?.revision).toBe('1');
    expect(store.read).toHaveBeenCalledTimes(1);
    expect(dataKeys.unwraps()).toBe(1);
  });

  it('after the TTL re-reads an unchanged row once and opens nothing', async () => {
    const dataKeys = memoryDataKeys();
    const rows = new Map([['t1', await row(dataKeys, 't1', initial)]]);
    const store = storeOf(rows);
    const time = clock();
    const ports = createAwsKeyRuntimePorts({ store, dataKeys, cacheTtlMs: 30_000, now: time.now });
    await ports.getPublicKeys({ tenantId: 't1', set: 'oidc' });
    time.advance(30_000);
    await ports.getPublicKeys({ tenantId: 't1', set: 'oidc' });
    // The timer was refreshed: the next read within the TTL is served from memory.
    time.advance(10_000);
    await ports.getPublicKeys({ tenantId: 't1', set: 'oidc' });
    expect(store.read).toHaveBeenCalledTimes(2);
    expect(dataKeys.unwraps()).toBe(1);
  });

  it('opens a new revision once and serves its active key', async () => {
    const dataKeys = memoryDataKeys();
    const rows = new Map([['t1', await row(dataKeys, 't1', initial)]]);
    const store = storeOf(rows);
    const time = clock();
    const ports = createAwsKeyRuntimePorts({ store, dataKeys, cacheTtlMs: 30_000, now: time.now });
    await ports.getSigningKey({ tenantId: 't1', algorithm: 'ES256' });
    rows.set('t1', await row(dataKeys, 't1', rotated));
    time.advance(30_000);
    const key = await ports.getSigningKey({ tenantId: 't1', algorithm: 'ES256' });
    expect(key?.kid).toBe(rotated.oidcEs256.activeKeyId);
    expect(key?.revision).toBe('2');
    expect(store.read).toHaveBeenCalledTimes(2);
    expect(dataKeys.unwraps()).toBe(2);
    const jwks = await ports.getPublicKeys({ tenantId: 't1', set: 'oidc' });
    expect(jwks.keys.map((jwk) => jwk.kid)).toEqual(
      expect.arrayContaining([initial.oidcEs256.activeKeyId, rotated.oidcEs256.activeKeyId])
    );
  });

  it('refuses an older state after a newer one was accepted, on every later read', async () => {
    const dataKeys = memoryDataKeys();
    const old = await row(dataKeys, 't1', initial);
    const rows = new Map([['t1', await row(dataKeys, 't1', rotated)]]);
    const store = storeOf(rows);
    const time = clock();
    const ports = createAwsKeyRuntimePorts({ store, dataKeys, cacheTtlMs: 30_000, now: time.now });
    await ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' });
    rows.set('t1', old);
    time.advance(30_000);
    const read = () => ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' });
    await expect(read()).rejects.toBeInstanceOf(KeyStateRegressionError);
    await expect(read()).rejects.toBeInstanceOf(KeyStateRegressionError);
    expect(dataKeys.unwraps()).toBe(1);
  });

  it('keeps refusing an older state after a failed read, a vanished row or an eviction', async () => {
    const dataKeys = memoryDataKeys();
    const old = await row(dataKeys, 't1', initial);
    const current = await row(dataKeys, 't1', rotated);
    const rows = new Map<string, StoredKeyState>([['t1', current]]);
    const store = storeOf(rows);
    const time = clock();
    const ports = createAwsKeyRuntimePorts({
      store,
      dataKeys,
      cacheTtlMs: 30_000,
      maxCachedTenants: 1,
      now: time.now,
    });
    const read = () => ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' });
    await read();
    // A row that disagrees with its envelope fails the read and empties the cache.
    rows.set('t1', { envelope: current.envelope, revision: 7 });
    time.advance(30_000);
    await expect(read()).rejects.toThrow();
    rows.set('t1', old);
    await expect(read()).rejects.toBeInstanceOf(KeyStateRegressionError);
    // The row vanishes.
    rows.delete('t1');
    await expect(read()).rejects.toBeInstanceOf(KeyStateRegressionError);
    // Another tenant evicts t1 from the opened-state cache.
    rows.set('t2', await row(dataKeys, 't2', initial));
    await ports.getSigningKey({ tenantId: 't2', algorithm: 'RS256' });
    rows.set('t1', old);
    await expect(read()).rejects.toBeInstanceOf(KeyStateRegressionError);
    // The accepted state itself is still served.
    rows.set('t1', current);
    await expect(read()).resolves.toMatchObject({ revision: '2' });
  });

  it('keeps the floor of a tenant that stays in use while many others are read', async () => {
    const dataKeys = memoryDataKeys();
    const old = await row(dataKeys, 't1', initial);
    const rows = new Map<string, StoredKeyState>([['t1', await row(dataKeys, 't1', rotated)]]);
    for (let index = 0; index < 200; index += 1)
      rows.set(`x${index}`, await row(dataKeys, `x${index}`, initial));
    const store = storeOf(rows);
    // Once re-reading the row on every call, once served from memory within the TTL.
    for (const cacheTtlMs of [0, 30_000]) {
      rows.set('t1', await row(dataKeys, 't1', rotated));
      const time = clock();
      const ports = createAwsKeyRuntimePorts({
        store,
        dataKeys,
        cacheTtlMs,
        maxCachedTenants: 2,
        now: time.now,
      });
      const read = () => ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' });
      await read();
      // 2 * 64 floors fit; more tenants than that are accepted in between.
      for (let index = 0; index < 200; index += 1) {
        const key = await ports.getSigningKey({ tenantId: `x${index}`, algorithm: 'RS256' });
        expect(key?.revision).toBe('1');
        await read();
      }
      rows.set('t1', old);
      time.advance(30_000);
      await expect(read()).rejects.toBeInstanceOf(KeyStateRegressionError);
    }
    // 201 sealed rows and some 800 reads: well past the default 5 s on a busy CI runner.
  }, 30_000);

  it('opens again an envelope whose bytes changed under the same revision and digest', async () => {
    const dataKeys = memoryDataKeys();
    const good = await row(dataKeys, 't1', initial);
    const rows = new Map<string, StoredKeyState>([['t1', good]]);
    const store = storeOf(rows);
    const time = clock();
    const ports = createAwsKeyRuntimePorts({ store, dataKeys, cacheTtlMs: 30_000, now: time.now });
    await ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' });
    const flipped = good.envelope.ciphertext.startsWith('A') ? 'B' : 'A';
    rows.set('t1', {
      revision: good.revision,
      envelope: { ...good.envelope, ciphertext: flipped + good.envelope.ciphertext.slice(1) },
    });
    time.advance(30_000);
    const read = () => ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' });
    await expect(read()).rejects.toThrow();
    // Nothing stays cached: the next read fails the same way instead of serving the old state.
    await expect(read()).rejects.toThrow();
  });

  it('throws when the row revision differs from its envelope, and keeps nothing cached', async () => {
    const dataKeys = memoryDataKeys();
    const good = await row(dataKeys, 't1', initial);
    const rows = new Map([['t1', good]]);
    const store = storeOf(rows);
    const time = clock();
    const ports = createAwsKeyRuntimePorts({ store, dataKeys, cacheTtlMs: 30_000, now: time.now });
    await ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' });
    rows.set('t1', { envelope: good.envelope, revision: good.revision + 1 });
    time.advance(30_000);
    await expect(ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' })).rejects.toThrow(
      'key_state_row_mismatch'
    );
    // No stale state is served afterwards either, even within what would have been the TTL.
    await expect(ports.getPublicKeys({ tenantId: 't1', set: 'oidc' })).rejects.toThrow(
      'key_state_row_mismatch'
    );
    expect(store.read).toHaveBeenCalledTimes(3);
  });

  it('throws when the envelope cannot be opened', async () => {
    const dataKeys = memoryDataKeys();
    const other = memoryDataKeys();
    const rows = new Map([['t1', await row(other, 't1', initial)]]);
    const ports = createAwsKeyRuntimePorts({ store: storeOf(rows), dataKeys });
    await expect(ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' })).rejects.toThrow(
      'key_manager_state_envelope_data_key_invalid'
    );
  });

  it('refuses an envelope sealed for another tenant', async () => {
    const dataKeys = memoryDataKeys();
    const rows = new Map([['t1', await row(dataKeys, 't2', initial)]]);
    const ports = createAwsKeyRuntimePorts({ store: storeOf(rows), dataKeys });
    await expect(ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' })).rejects.toThrow(
      'key_state_row_mismatch'
    );
    expect(dataKeys.unwraps()).toBe(0);
  });

  it('answers a missing row with no keys', async () => {
    const dataKeys = memoryDataKeys();
    const ports = createAwsKeyRuntimePorts({ store: storeOf(new Map()), dataKeys });
    await expect(ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' })).resolves.toBeNull();
    await expect(ports.getPublicKeys({ tenantId: 't1', set: 'oidc' })).resolves.toEqual({
      keys: [],
      revision: '0',
      digest: '',
    });
  });

  it('shares one in-flight load between concurrent callers of a tenant', async () => {
    const dataKeys = memoryDataKeys();
    const rows = new Map([['t1', await row(dataKeys, 't1', initial)]]);
    const store = storeOf(rows);
    const ports = createAwsKeyRuntimePorts({ store, dataKeys });
    const results = await Promise.all([
      ports.getSigningKey({ tenantId: 't1', algorithm: 'RS256' }),
      ports.getSigningKey({ tenantId: 't1', algorithm: 'PS256' }),
      ports.getPublicKeys({ tenantId: 't1', set: 'rsa-signing' }),
    ]);
    expect(results.every((result) => result !== null)).toBe(true);
    expect(store.read).toHaveBeenCalledTimes(1);
    expect(dataKeys.unwraps()).toBe(1);
  });

  it('bounds the cache, dropping the least recently used tenant', async () => {
    const dataKeys = memoryDataKeys();
    const rows = new Map<string, StoredKeyState>();
    for (const tenant of ['t1', 't2', 't3']) rows.set(tenant, await row(dataKeys, tenant, initial));
    const store = storeOf(rows);
    const ports = createAwsKeyRuntimePorts({ store, dataKeys, maxCachedTenants: 2 });
    const read = (tenantId: string) => ports.getSigningKey({ tenantId, algorithm: 'RS256' });
    await read('t1');
    await read('t2');
    await read('t1'); // t2 is now the least recently used
    await read('t3'); // drops t2
    expect(store.read).toHaveBeenCalledTimes(3);
    await read('t1');
    await read('t3');
    expect(store.read).toHaveBeenCalledTimes(3);
    await read('t2');
    expect(store.read).toHaveBeenCalledTimes(4);
  });

  it('refuses an invalid cache configuration', () => {
    const dataKeys = memoryDataKeys();
    const store = storeOf(new Map());
    expect(() => createAwsKeyRuntimePorts({ store, dataKeys, cacheTtlMs: -1 })).toThrow(
      'key_state_cache_ttl_invalid'
    );
    expect(() => createAwsKeyRuntimePorts({ store, dataKeys, maxCachedTenants: 0 })).toThrow(
      'key_state_cache_size_invalid'
    );
  });
});

describe('request object encryption key filter', () => {
  async function portsFor(filter?: 'none' | 'exclude_request_object_encryption') {
    const dataKeys = memoryDataKeys();
    const rows = new Map([['t1', await row(dataKeys, 't1', initial)]]);
    return createAwsKeyRuntimePorts({
      store: storeOf(rows),
      dataKeys,
      ...(filter ? { publicSetFilter: filter } : {}),
    });
  }

  it('serves the encryption keys by default', async () => {
    for (const ports of [await portsFor(), await portsFor('none')]) {
      const { keys } = await ports.getPublicKeys({ tenantId: 't1', set: 'oidc' });
      expect(keys.filter((jwk) => jwk.use === 'enc').map((jwk) => jwk.kid)).toEqual(
        initial.requestObjectEnc.keys.map((key) => key.kid)
      );
      expect(initial.requestObjectEnc.keys.length).toBeGreaterThan(0);
    }
  });

  it('drops them from the oidc set and keeps every other key, the revision and the digest', async () => {
    const plain = await portsFor();
    const filtered = await portsFor('exclude_request_object_encryption');
    const all = await plain.getPublicKeys({ tenantId: 't1', set: 'oidc' });
    const kept = await filtered.getPublicKeys({ tenantId: 't1', set: 'oidc' });
    const encKids = new Set(initial.requestObjectEnc.keys.map((key) => key.kid));
    expect(kept.keys.some((jwk) => jwk.use === 'enc' || encKids.has(jwk.kid as string))).toBe(
      false
    );
    expect(kept.keys).toEqual(all.keys.filter((jwk) => jwk.use !== 'enc'));
    expect(kept.keys.length).toBeGreaterThan(0);
    expect(kept.revision).toBe(all.revision);
    expect(kept.digest).toBe(all.digest);
  });

  it('never filters the rsa-signing set, signing keys or secrets', async () => {
    const plain = await portsFor();
    const filtered = await portsFor('exclude_request_object_encryption');
    await expect(filtered.getPublicKeys({ tenantId: 't1', set: 'rsa-signing' })).resolves.toEqual(
      await plain.getPublicKeys({ tenantId: 't1', set: 'rsa-signing' })
    );
    await expect(filtered.getSigningKey({ tenantId: 't1', algorithm: 'ES256' })).resolves.toEqual(
      await plain.getSigningKey({ tenantId: 't1', algorithm: 'ES256' })
    );
    await expect(filtered.getSecret({ tenantId: 't1', secretRef: 'none' })).resolves.toEqual(
      await plain.getSecret({ tenantId: 't1', secretRef: 'none' })
    );
  });

  it('wraps any ports, leaving the inner ones untouched', async () => {
    const inner = await portsFor();
    const wrapped = withoutRequestObjectEncryptionKeys(inner);
    expect(wrapped).not.toBe(inner);
    const kept = await wrapped.getPublicKeys({ tenantId: 't1', set: 'oidc' });
    const direct = await inner.getPublicKeys({ tenantId: 't1', set: 'oidc' });
    expect(direct.keys.some((jwk) => jwk.use === 'enc')).toBe(true);
    expect(kept.keys.some((jwk) => jwk.use === 'enc')).toBe(false);
  });
});

describe('createAwsKeyRuntimePorts getSecret', () => {
  const SECRET_REF = 'tenant:t1:consent:ip-salt';
  const active = { kid: 'secret-a', value: 'a'.repeat(43), createdAt: NOW - 5_000 };
  const previous = { kid: 'secret-p', value: 'p'.repeat(43), createdAt: NOW - 9_000 };

  async function portsWith(secrets: KeyManagerTenantBackupSnapshot['rsa']['secrets']) {
    const dataKeys = memoryDataKeys();
    const snapshot = structuredClone(initial);
    snapshot.rsa.secrets = secrets;
    const rows = new Map([['t1', await row(dataKeys, 't1', snapshot)]]);
    return createAwsKeyRuntimePorts({ store: storeOf(rows), dataKeys, now: () => NOW });
  }

  it('returns the secret with when it last changed, and the state it was read from', async () => {
    const ports = await portsWith({
      [SECRET_REF]: { secretRef: SECRET_REF, active, previous, updatedAt: NOW - 1_000 },
    });
    const secret = await ports.getSecret({ tenantId: 't1', secretRef: SECRET_REF });
    expect(secret).toEqual({
      secretRef: SECRET_REF,
      active,
      previous,
      updatedAt: NOW - 1_000,
      revision: '1',
      digest: expect.any(String) as string,
    });
    const keys = await ports.getPublicKeys({ tenantId: 't1', set: 'oidc' });
    expect(secret?.digest).toBe(keys.digest);
  });

  it('answers null for a missing secret, an inherited name and a tenant without state', async () => {
    const ports = await portsWith({
      [SECRET_REF]: { secretRef: SECRET_REF, active, updatedAt: NOW },
    });
    await expect(ports.getSecret({ tenantId: 't1', secretRef: 'other' })).resolves.toBeNull();
    await expect(ports.getSecret({ tenantId: 't1', secretRef: 'constructor' })).resolves.toBeNull();
    await expect(ports.getSecret({ tenantId: 't2', secretRef: SECRET_REF })).resolves.toBeNull();
  });

  it('hands out copies: changing a returned version never changes the next answer', async () => {
    const ports = await portsWith({
      [SECRET_REF]: { secretRef: SECRET_REF, active, updatedAt: NOW },
    });
    const first = await ports.getSecret({ tenantId: 't1', secretRef: SECRET_REF });
    if (!first) throw new Error('missing');
    first.active.value = 'changed';
    const second = await ports.getSecret({ tenantId: 't1', secretRef: SECRET_REF });
    expect(second?.active.value).toBe(active.value);
    expect(second).not.toHaveProperty('previous');
  });
});
