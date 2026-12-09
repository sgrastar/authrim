import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, exportPKCS8, generateKeyPair, importPKCS8, type JWK } from 'jose';
import {
  createSigningKeyCache,
  getRs256VerificationKeyFromPorts,
  getTenantSigningKey,
  readKeyVersionSignal,
  SigningKeyNotFoundError,
} from '../tenant-keys';
import { getJwksWithCache, getPublicKeyByKid } from '../jwks-cache';
import type { Env } from '../../types/env';
import type { KeyRuntimePorts, KeyRuntimeSigningKey } from '../../types/key-runtime-ports';

let pemA: string;
let pemB: string;
let pemES: string;
let pemPS: string;

beforeAll(async () => {
  const a = await generateKeyPair('RS256', { extractable: true });
  const b = await generateKeyPair('RS256', { extractable: true });
  const es = await generateKeyPair('ES256', { extractable: true });
  const ps = await generateKeyPair('PS256', { extractable: true });
  pemA = await exportPKCS8(a.privateKey);
  pemB = await exportPKCS8(b.privateKey);
  pemES = await exportPKCS8(es.privateKey);
  pemPS = await exportPKCS8(ps.privateKey);
});

afterEach(() => {
  vi.restoreAllMocks();
});

function newCache() {
  return createSigningKeyCache({ ttlMs: 60_000, maxEntries: 8 });
}

function kvWithVersion(read: () => string | null) {
  return { get: vi.fn(async () => read()), put: vi.fn() };
}

function keyManagerEnv(
  rpc: {
    getActiveKeyWithPrivateRpc?: () => Promise<unknown>;
    getActiveOIDCSigningKeyWithPrivateRpc?: (alg: string) => Promise<unknown>;
    rotateKeysWithPrivateRpc?: () => Promise<unknown>;
  },
  kv = kvWithVersion(() => 'v1')
) {
  const stub = {
    getActiveKeyWithPrivateRpc: vi.fn(rpc.getActiveKeyWithPrivateRpc ?? (async () => null)),
    getActiveOIDCSigningKeyWithPrivateRpc: vi.fn(
      rpc.getActiveOIDCSigningKeyWithPrivateRpc ?? (async () => null)
    ),
    rotateKeysWithPrivateRpc: vi.fn(rpc.rotateKeysWithPrivateRpc ?? (async () => null)),
  };
  const env = {
    AUTHRIM_CONFIG: kv,
    KEY_MANAGER: { idFromName: vi.fn(() => 'id'), get: vi.fn(() => stub) },
  } as unknown as Env;
  return { env, stub, kv };
}

function portEnv(getSigningKey: KeyRuntimePorts['getSigningKey'], extra: Partial<Env> = {}) {
  const kv = kvWithVersion(() => 'kv-signal');
  const keyManagerGet = vi.fn();
  const ports: KeyRuntimePorts = {
    getSigningKey: vi.fn(getSigningKey),
    getPublicKeys: vi.fn(async () => ({ keys: [], revision: '1', digest: 'd' })),
    getSecret: vi.fn(async () => null),
  };
  const env = {
    AUTHRIM_CONFIG: kv,
    KEY_MANAGER: { idFromName: vi.fn(), get: keyManagerGet },
    KEY_RUNTIME_PORTS: ports,
    ...extra,
  } as unknown as Env;
  return { env, ports, kv, keyManagerGet };
}

describe('getTenantSigningKey: KEY_RUNTIME_PORTS path', () => {
  it('fails when the port holds no key, without generating one or touching the KeyManager', async () => {
    const { env, ports, kv, keyManagerGet } = portEnv(async () => null);
    await expect(
      getTenantSigningKey(env, 't1', { cache: newCache(), keyManagerRead: 'active-or-rotate' })
    ).rejects.toBeInstanceOf(SigningKeyNotFoundError);
    expect(ports.getSigningKey).toHaveBeenCalledWith({ tenantId: 't1', algorithm: 'RS256' });
    expect(keyManagerGet).not.toHaveBeenCalled();
    expect(kv.get).not.toHaveBeenCalled();
  });

  it('returns exactly the key a kid names', async () => {
    const keys: Record<string, KeyRuntimeSigningKey> = {
      'kid-a': { kid: 'kid-a', privateKeyPem: pemA, revision: '3', digest: 'x' },
      'kid-b': { kid: 'kid-b', privateKeyPem: pemB, revision: '3', digest: 'x' },
    };
    const { env, ports } = portEnv(async ({ kid }) => (kid ? (keys[kid] ?? null) : keys['kid-a']));
    const result = await getTenantSigningKey(env, 't1', {
      cache: newCache(),
      keyManagerRead: 'active-only',
      kid: 'kid-b',
    });
    expect(result.kid).toBe('kid-b');
    expect(ports.getSigningKey).toHaveBeenCalledWith({
      tenantId: 't1',
      algorithm: 'RS256',
      kid: 'kid-b',
    });
    await expect(
      getTenantSigningKey(env, 't1', {
        cache: newCache(),
        keyManagerRead: 'active-only',
        kid: 'kid-missing',
      })
    ).rejects.toBeInstanceOf(SigningKeyNotFoundError);
  });

  it('rejects a port answer whose kid differs from the requested kid', async () => {
    const { env } = portEnv(async () => ({
      kid: 'kid-a',
      privateKeyPem: pemA,
      revision: '1',
      digest: 'x',
    }));
    await expect(
      getTenantSigningKey(env, 't1', {
        cache: newCache(),
        keyManagerRead: 'active-only',
        kid: 'kid-b',
      })
    ).rejects.toBeInstanceOf(SigningKeyNotFoundError);
  });

  it('reuses the imported key while the revision is unchanged and refreshes it when it changes', async () => {
    let current: KeyRuntimeSigningKey = {
      kid: 'kid-a',
      privateKeyPem: pemA,
      revision: '1',
      digest: 'x',
    };
    const { env } = portEnv(async () => current);
    const cache = newCache();
    const options = { cache, keyManagerRead: 'active-or-rotate' as const };

    const first = await getTenantSigningKey(env, 't1', options);
    const again = await getTenantSigningKey(env, 't1', options);
    expect(again.privateKey).toBe(first.privateKey);

    // Same kid, new revision: the cached key must not be served under the new state
    current = { ...current, privateKeyPem: pemB, revision: '2' };
    const afterRevision = await getTenantSigningKey(env, 't1', options);
    expect(afterRevision.privateKey).not.toBe(first.privateKey);

    // Same revision, different digest (a diverged history): refreshed as well
    current = { ...current, privateKeyPem: pemA, digest: 'y' };
    const afterDigest = await getTenantSigningKey(env, 't1', options);
    expect(afterDigest.privateKey).not.toBe(afterRevision.privateKey);
  });

  it('keeps tenants apart in the cache', async () => {
    const { env } = portEnv(async ({ tenantId }) => ({
      kid: `kid-${tenantId}`,
      privateKeyPem: tenantId === 't1' ? pemA : pemB,
      revision: '1',
      digest: 'x',
    }));
    const cache = newCache();
    const t1 = await getTenantSigningKey(env, 't1', { cache, keyManagerRead: 'active-only' });
    const t2 = await getTenantSigningKey(env, 't2', { cache, keyManagerRead: 'active-only' });
    expect(t1.kid).toBe('kid-t1');
    expect(t2.kid).toBe('kid-t2');
    expect(t2.privateKey).not.toBe(t1.privateKey);
  });

  it('never returns a cached key once the port answers null or fails', async () => {
    let answer: () => Promise<KeyRuntimeSigningKey | null> = async () => ({
      kid: 'kid-a',
      privateKeyPem: pemA,
      revision: '1',
      digest: 'x',
    });
    const { env } = portEnv(() => answer());
    const cache = newCache();
    const options = { cache, keyManagerRead: 'active-or-rotate' as const };
    await getTenantSigningKey(env, 't1', options);

    answer = async () => null;
    await expect(getTenantSigningKey(env, 't1', options)).rejects.toBeInstanceOf(
      SigningKeyNotFoundError
    );
    answer = async () => Promise.reject(new Error('port down'));
    await expect(getTenantSigningKey(env, 't1', options)).rejects.toThrow('port down');
  });

  it('keeps two tenants apart even with the same kid, revision and digest', async () => {
    const { env } = portEnv(async ({ tenantId }) => ({
      kid: 'shared-kid',
      privateKeyPem: tenantId === 't1' ? pemA : pemB,
      revision: '1',
      digest: 'x',
    }));
    const cache = newCache();
    const t1 = await getTenantSigningKey(env, 't1', { cache, keyManagerRead: 'active-only' });
    const t2 = await getTenantSigningKey(env, 't2', { cache, keyManagerRead: 'active-only' });
    expect(t2.privateKey).not.toBe(t1.privateKey);
    expect(
      (await getTenantSigningKey(env, 't1', { cache, keyManagerRead: 'active-only' })).privateKey
    ).toBe(t1.privateKey);
  });

  it('refreshes when only the kid changes', async () => {
    let current: KeyRuntimeSigningKey = {
      kid: 'kid-a',
      privateKeyPem: pemA,
      revision: '1',
      digest: 'x',
    };
    const { env } = portEnv(async () => current);
    const cache = newCache();
    const first = await getTenantSigningKey(env, 't1', { cache, keyManagerRead: 'active-only' });
    current = { ...current, kid: 'kid-b', privateKeyPem: pemB };
    const next = await getTenantSigningKey(env, 't1', { cache, keyManagerRead: 'active-only' });
    expect(next.kid).toBe('kid-b');
    expect(next.privateKey).not.toBe(first.privateKey);
  });
});

describe('getTenantSigningKey: KeyManager path', () => {
  it('rejects selecting a key by kid', async () => {
    const { env, stub } = keyManagerEnv({});
    await expect(
      getTenantSigningKey(env, 't1', {
        cache: newCache(),
        keyManagerRead: 'active-or-rotate',
        kid: 'kid-a',
      })
    ).rejects.toThrow('requires KEY_RUNTIME_PORTS');
    expect(stub.getActiveKeyWithPrivateRpc).not.toHaveBeenCalled();
  });

  it('active-or-rotate generates an RS256 key when none is active', async () => {
    const { env, stub } = keyManagerEnv({
      rotateKeysWithPrivateRpc: async () => ({ kid: 'rotated', privatePEM: pemA }),
    });
    const result = await getTenantSigningKey(env, 't1', {
      cache: newCache(),
      keyManagerRead: 'active-or-rotate',
    });
    expect(result.kid).toBe('rotated');
    expect(stub.rotateKeysWithPrivateRpc).toHaveBeenCalledTimes(1);
  });

  it('active-only fails without generating when no RS256 key is active', async () => {
    const { env, stub } = keyManagerEnv({});
    await expect(
      getTenantSigningKey(env, 't1', { cache: newCache(), keyManagerRead: 'active-only' })
    ).rejects.toThrow('Private key not available from KeyManager');
    expect(stub.rotateKeysWithPrivateRpc).not.toHaveBeenCalled();
  });

  it('oidc-active-or-create reads RS256 through the OIDC RPC', async () => {
    const { env, stub } = keyManagerEnv({
      getActiveOIDCSigningKeyWithPrivateRpc: async () => ({ kid: 'oidc', privatePEM: pemA }),
    });
    const result = await getTenantSigningKey(env, 't1', {
      cache: newCache(),
      keyManagerRead: 'oidc-active-or-create',
    });
    expect(result.kid).toBe('oidc');
    expect(stub.getActiveOIDCSigningKeyWithPrivateRpc).toHaveBeenCalledWith('RS256');
    expect(stub.getActiveKeyWithPrivateRpc).not.toHaveBeenCalled();
  });

  it('re-reads the KeyManager when the KV key-version signal changes', async () => {
    let signal = 'v1';
    const { env, stub } = keyManagerEnv(
      { getActiveKeyWithPrivateRpc: async () => ({ kid: 'k', privatePEM: pemA }) },
      kvWithVersion(() => signal)
    );
    const cache = newCache();
    const options = { cache, keyManagerRead: 'active-or-rotate' as const };
    const first = await getTenantSigningKey(env, 't1', options);
    expect((await getTenantSigningKey(env, 't1', options)).privateKey).toBe(first.privateKey);
    expect(stub.getActiveKeyWithPrivateRpc).toHaveBeenCalledTimes(1);

    signal = 'v2';
    const refreshed = await getTenantSigningKey(env, 't1', options);
    expect(refreshed.privateKey).not.toBe(first.privateKey);
    expect(stub.getActiveKeyWithPrivateRpc).toHaveBeenCalledTimes(2);
  });

  it('re-reads the KeyManager when expectedKid names a key other than the cached one', async () => {
    const { env, stub } = keyManagerEnv({
      getActiveKeyWithPrivateRpc: async () => ({ kid: 'k', privatePEM: pemA }),
    });
    const cache = newCache();
    await getTenantSigningKey(env, 't1', { cache, keyManagerRead: 'active-or-rotate' });
    await getTenantSigningKey(env, 't1', {
      cache,
      keyManagerRead: 'active-or-rotate',
      expectedKid: 'k',
    });
    expect(stub.getActiveKeyWithPrivateRpc).toHaveBeenCalledTimes(1);
    await getTenantSigningKey(env, 't1', {
      cache,
      keyManagerRead: 'active-or-rotate',
      expectedKid: 'other',
    });
    expect(stub.getActiveKeyWithPrivateRpc).toHaveBeenCalledTimes(2);
  });

  it('reuses a cached key until the TTL boundary and re-reads at it', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { env, stub } = keyManagerEnv({
      getActiveKeyWithPrivateRpc: async () => ({ kid: 'k', privatePEM: pemA }),
    });
    const cache = newCache(); // ttlMs 60_000
    const options = { cache, keyManagerRead: 'active-or-rotate' as const };
    await getTenantSigningKey(env, 't1', options);
    now.mockReturnValue(1_000_000 + 59_999);
    await getTenantSigningKey(env, 't1', options);
    expect(stub.getActiveKeyWithPrivateRpc).toHaveBeenCalledTimes(1);
    now.mockReturnValue(1_000_000 + 60_000);
    await getTenantSigningKey(env, 't1', options);
    expect(stub.getActiveKeyWithPrivateRpc).toHaveBeenCalledTimes(2);
  });

  it('reuses a key matching expectedKid past the TTL while the signal is unchanged', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const { env, stub } = keyManagerEnv({
      getActiveKeyWithPrivateRpc: async () => ({ kid: 'k', privatePEM: pemA }),
    });
    const cache = newCache();
    const first = await getTenantSigningKey(env, 't1', {
      cache,
      keyManagerRead: 'active-or-rotate',
    });
    now.mockReturnValue(1_000_000 + 10 * 60_000);
    const reused = await getTenantSigningKey(env, 't1', {
      cache,
      keyManagerRead: 'active-or-rotate',
      expectedKid: 'k',
    });
    expect(reused.privateKey).toBe(first.privateKey);
    expect(stub.getActiveKeyWithPrivateRpc).toHaveBeenCalledTimes(1);
  });

  it('reads ES256 and PS256 through the OIDC RPC and caches them apart from RS256', async () => {
    const { env, stub } = keyManagerEnv({
      getActiveKeyWithPrivateRpc: async () => ({ kid: 'rs', privatePEM: pemA }),
      getActiveOIDCSigningKeyWithPrivateRpc: async (alg) =>
        alg === 'ES256' ? { kid: 'es', privatePEM: pemES } : { kid: 'ps', privatePEM: pemPS },
    });
    const cache = newCache();
    for (const mode of ['active-or-rotate', 'active-only'] as const) {
      cache.entries.clear();
      stub.getActiveOIDCSigningKeyWithPrivateRpc.mockClear();
      const rs = await getTenantSigningKey(env, 't1', { cache, keyManagerRead: mode });
      const es = await getTenantSigningKey(env, 't1', {
        cache,
        keyManagerRead: mode,
        algorithm: 'ES256',
      });
      const ps = await getTenantSigningKey(env, 't1', {
        cache,
        keyManagerRead: mode,
        algorithm: 'PS256',
      });
      expect([rs.kid, es.kid, ps.kid]).toEqual(['rs', 'es', 'ps']);
      expect(stub.getActiveOIDCSigningKeyWithPrivateRpc.mock.calls).toEqual([['ES256'], ['PS256']]);
      expect(
        (await getTenantSigningKey(env, 't1', { cache, keyManagerRead: mode, algorithm: 'ES256' }))
          .privateKey
      ).toBe(es.privateKey);
      expect([...cache.entries.keys()]).toEqual(['t1:RS256', 't1:ES256', 't1:PS256']);
    }
  });

  it('oidc-active-or-create keeps each original error message for an invalid response', async () => {
    const cases: Array<[unknown, string]> = [
      [undefined, 'Failed to retrieve signing key: keyData is undefined'],
      [{ privatePEM: 'pem' }, 'Failed to retrieve signing key: kid is missing'],
      [{ kid: 'k' }, 'Failed to retrieve signing key: privatePEM is missing'],
      [
        { kid: 'k', privatePEM: 123 },
        'Failed to retrieve signing key: privatePEM is invalid (type: number, length: undefined)',
      ],
    ];
    for (const [answer, message] of cases) {
      const { env } = keyManagerEnv({ getActiveOIDCSigningKeyWithPrivateRpc: async () => answer });
      await expect(
        getTenantSigningKey(env, 't1', {
          cache: newCache(),
          keyManagerRead: 'oidc-active-or-create',
        })
      ).rejects.toThrow(message);
    }
  });

  it('readVersionSignalWheneverCached reads the signal before the KeyManager for any cached entry', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const order: string[] = [];
    const kv = {
      get: vi.fn(async () => {
        order.push('kv');
        return 'v1';
      }),
      put: vi.fn(),
    };
    const { env } = keyManagerEnv(
      {
        getActiveKeyWithPrivateRpc: async () => {
          order.push('key-manager');
          return { kid: 'k', privatePEM: pemA };
        },
      },
      kv
    );
    const cache = newCache();
    const importPrivateKey = async (pem: string, alg: Parameters<typeof importPKCS8>[1]) => {
      order.push('import');
      return importPKCS8(pem, alg);
    };
    const options = {
      cache,
      keyManagerRead: 'active-or-rotate' as const,
      readVersionSignalWheneverCached: true,
      importPrivateKey,
    };
    await getTenantSigningKey(env, 't1', options);
    expect(order).toEqual(['key-manager', 'import', 'kv']);

    // Within the TTL and unchanged: one signal read, reused
    order.length = 0;
    await getTenantSigningKey(env, 't1', options);
    expect(order).toEqual(['kv']);

    // Past the TTL: the signal is still read first, then the KeyManager
    order.length = 0;
    now.mockReturnValue(1_000_000 + 60_000);
    await getTenantSigningKey(env, 't1', options);
    expect(order).toEqual(['kv', 'key-manager', 'import', 'kv']);

    // Default mode past the TTL: no signal read before the KeyManager
    order.length = 0;
    now.mockReturnValue(1_000_000 + 120_001);
    await getTenantSigningKey(env, 't1', { ...options, readVersionSignalWheneverCached: false });
    expect(order).toEqual(['key-manager', 'import', 'kv']);
  });

  it('calls the hooks at their points on the KeyManager path only', async () => {
    const events: string[] = [];
    const hooks = {
      beforeGenerate: () => events.push('beforeGenerate'),
      afterGenerate: (kid: string) => events.push(`afterGenerate:${kid}`),
      onKeyManagerKey: (key: { kid?: string }) => events.push(`onKeyManagerKey:${key.kid}`),
      beforeImport: (key: { kid: string }) => events.push(`beforeImport:${key.kid}`),
      afterCache: (kid: string) => events.push(`afterCache:${kid}`),
    };
    const { env } = keyManagerEnv({
      rotateKeysWithPrivateRpc: async () => ({ kid: 'new', privatePEM: pemA }),
    });
    await getTenantSigningKey(env, 't1', {
      cache: newCache(),
      keyManagerRead: 'active-or-rotate',
      hooks,
    });
    expect(events).toEqual([
      'beforeGenerate',
      'afterGenerate:new',
      'onKeyManagerKey:new',
      'beforeImport:new',
      'afterCache:new',
    ]);

    events.length = 0;
    const { env: withPorts } = portEnv(async () => ({
      kid: 'p',
      privateKeyPem: pemA,
      revision: '1',
      digest: 'x',
    }));
    await getTenantSigningKey(withPorts, 't1', {
      cache: newCache(),
      keyManagerRead: 'active-or-rotate',
      hooks,
    });
    expect(events).toEqual([]);
  });

  it('reads the KV signal as an empty string when it is absent or unreadable', async () => {
    const env = {
      AUTHRIM_CONFIG: { get: vi.fn(async () => Promise.reject(new Error('kv down'))) },
    } as unknown as Env;
    await expect(readKeyVersionSignal(env, 't1')).resolves.toBe('');
    await expect(readKeyVersionSignal({} as Env, 't1')).resolves.toBe('');
  });
});

describe('public keys on the KEY_RUNTIME_PORTS path', () => {
  const jwk: JWK = { kty: 'RSA', kid: 'pub-1', n: 'n', e: 'AQAB', alg: 'RS256' };

  it('getJwksWithCache reads the port without the KV signal or the KV cache', async () => {
    const getPublicKeys = vi.fn(async () => ({ keys: [jwk], revision: '1', digest: 'd' }));
    const kv = kvWithVersion(() => 'kv-signal');
    const env = {
      AUTHRIM_CONFIG: kv,
      KEY_RUNTIME_PORTS: { getPublicKeys, getSigningKey: vi.fn(), getSecret: vi.fn() },
    } as unknown as Env;
    const result = await getJwksWithCache(env, 'port-tenant');
    expect(result).toEqual({ keys: [jwk], source: 'port' });
    expect(getPublicKeys).toHaveBeenCalledWith({ tenantId: 'port-tenant', set: 'rsa-signing' });
    expect(kv.get).not.toHaveBeenCalled();
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('getJwksWithCache reports a port failure as unavailable', async () => {
    const env = {
      KEY_RUNTIME_PORTS: {
        getPublicKeys: vi.fn(async () => Promise.reject(new Error('down'))),
        getSigningKey: vi.fn(),
        getSecret: vi.fn(),
      },
    } as unknown as Env;
    const result = await getJwksWithCache(env, 'port-tenant');
    expect(result).toEqual({ keys: [], source: 'port', unavailable: true });
  });

  it('getJwksWithCache never stands PUBLIC_JWK_JSON in for the port', async () => {
    const stale = JSON.stringify({ kty: 'RSA', kid: 'stale', n: 'n', e: 'AQAB' });
    const portEnv = (getPublicKeys: KeyRuntimePorts['getPublicKeys']) =>
      ({
        PUBLIC_JWK_JSON: stale,
        KEY_RUNTIME_PORTS: { getPublicKeys, getSigningKey: vi.fn(), getSecret: vi.fn() },
      }) as unknown as Env;
    const empty = portEnv(async () => ({ keys: [], revision: '1', digest: 'd' }));
    await expect(getJwksWithCache(empty, 'port-tenant')).resolves.toEqual({
      keys: [],
      source: 'port',
    });
    const down = portEnv(async () => Promise.reject(new Error('down')));
    await expect(getJwksWithCache(down, 'port-tenant')).resolves.toEqual({
      keys: [],
      source: 'port',
      unavailable: true,
    });
  });

  it('getPublicKeyByKid reads the port, not the KeyManager', async () => {
    const pair = await generateKeyPair('RS256', { extractable: true });
    const publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'pub-2', alg: 'RS256' };
    const keyManagerGet = vi.fn();
    const env = {
      KEY_MANAGER: { idFromName: vi.fn(), get: keyManagerGet },
      KEY_RUNTIME_PORTS: {
        getPublicKeys: vi.fn(async () => ({ keys: [publicJwk], revision: '1', digest: 'd' })),
        getSigningKey: vi.fn(),
        getSecret: vi.fn(),
      },
    } as unknown as Env;
    await expect(getPublicKeyByKid(env, 't1', 'pub-2')).resolves.not.toBeNull();
    await expect(getPublicKeyByKid(env, 't1', 'missing')).resolves.toBeNull();
    expect(keyManagerGet).not.toHaveBeenCalled();
  });
});

describe('getRs256VerificationKeyFromPorts', () => {
  async function portWithKeys(kids: string[]) {
    const keys: JWK[] = [];
    for (const kid of kids) {
      const { publicKey } = await generateKeyPair('RS256', { extractable: true });
      keys.push({ ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' });
    }
    const getPublicKeys = vi.fn(async () => ({ keys, revision: '1', digest: 'd' }));
    const ports: KeyRuntimePorts = { getPublicKeys, getSigningKey: vi.fn(), getSecret: vi.fn() };
    return { ports, getPublicKeys };
  }

  it('returns the key the kid names, read for that tenant', async () => {
    const { ports, getPublicKeys } = await portWithKeys(['k1', 'k2']);
    const importPublicKey = vi.fn(async (jwk: JWK) => jwk as unknown as CryptoKey);
    const key = await getRs256VerificationKeyFromPorts(ports, 'port-tenant', {
      kid: 'k2',
      importPublicKey,
    });
    expect((key as unknown as JWK).kid).toBe('k2');
    expect(getPublicKeys).toHaveBeenCalledWith({ tenantId: 'port-tenant', set: 'rsa-signing' });
  });

  it('returns the first key without a kid and imports with jose by default', async () => {
    const { ports } = await portWithKeys(['k1', 'k2']);
    const key = await getRs256VerificationKeyFromPorts(ports, 'port-tenant');
    expect(key.type).toBe('public');
  });

  it('fails for a kid the port does not hold and for an empty key set', async () => {
    const { ports } = await portWithKeys(['k1']);
    await expect(
      getRs256VerificationKeyFromPorts(ports, 'port-tenant', { kid: 'other' })
    ).rejects.toThrow('Signing key not found or has been revoked');
    const empty = await portWithKeys([]);
    await expect(getRs256VerificationKeyFromPorts(empty.ports, 'port-tenant')).rejects.toThrow(
      'No valid keys in JWKS'
    );
  });

  it('propagates a port failure', async () => {
    const ports: KeyRuntimePorts = {
      getPublicKeys: vi.fn(async () => Promise.reject(new Error('down'))),
      getSigningKey: vi.fn(),
      getSecret: vi.fn(),
    };
    await expect(getRs256VerificationKeyFromPorts(ports, 'port-tenant')).rejects.toThrow('down');
  });
});
