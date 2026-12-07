/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-non-null-assertion */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../types/env';

const h = vi.hoisted(() => ({
  stubCalls: [] as Array<[unknown, string, string]>,
  regionConfig: null as any,
  resolution: null as any,
  configCalls: [] as unknown[][],
  resolveCalls: [] as unknown[][],
}));

vi.mock('../region-sharding', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../region-sharding')>();
  return {
    ...actual,
    getRegionAwareDOStub: (ns: unknown, name: string, region: string) => {
      h.stubCalls.push([ns, name, region]);
      return { regionStub: name, region };
    },
    getRegionShardConfig: async (...args: unknown[]) => {
      h.configCalls.push(args);
      return h.regionConfig;
    },
    resolveShardForNewResource: (...args: unknown[]) => {
      h.resolveCalls.push(args);
      return h.resolution;
    },
  };
});

import {
  DEFAULT_REFRESH_TOKEN_SHARD_COUNT,
  GLOBAL_CONFIG_KEY,
  MAX_PREVIOUS_GENERATIONS,
  SHARD_CONFIG_CACHE_TTL_MS,
  SHARD_CONFIG_KV_PREFIX,
  buildRefreshTokenRotatorInstanceName,
  buildRegionAwareRefreshTokenInstanceName,
  buildShardConfigKvKey,
  clearShardConfigCache,
  createNewGeneration,
  createRefreshTokenJti,
  createRegionAwareRefreshTokenJti,
  findGenerationShardCount,
  generateRefreshTokenRandomPart,
  generateRegionAwareRefreshTokenJti,
  getRefreshTokenRotatorId,
  getRefreshTokenRoutingInfo,
  getRefreshTokenShardConfig,
  getRefreshTokenShardIndex,
  getRefreshTokenShardIndexSync,
  parseRefreshTokenJti,
  remapRefreshTokenShardIndex,
  routeRefreshToken,
  routeRefreshTokenWithRegion,
  saveRefreshTokenShardConfig,
  type RefreshTokenShardConfig,
} from '../refresh-token-sharding';

const NOW = 1_800_000_000_000;

function cfg(over: Partial<RefreshTokenShardConfig> = {}): RefreshTokenShardConfig {
  return {
    currentGeneration: 2,
    currentShardCount: 8,
    previousGenerations: [{ generation: 1, shardCount: 4, deprecatedAt: 5 }],
    updatedAt: 10,
    ...over,
  };
}

function makeKv(initial: Record<string, unknown> = {}) {
  const data = new Map<string, string>(
    Object.entries(initial).map(([k, v]) => [k, JSON.stringify(v)])
  );
  return {
    data,
    get: vi.fn(async (key: string) => {
      const raw = data.get(key);
      return raw === undefined ? null : JSON.parse(raw);
    }),
    put: vi.fn(async (key: string, value: string) => {
      data.set(key, value);
    }),
  };
}

function makeNamespace() {
  const calls: string[] = [];
  const ns = {
    calls,
    idFromName: vi.fn((name: string) => {
      calls.push(name);
      return { id: name };
    }),
    get: vi.fn((id: { id: string }) => ({ stubFor: id.id })),
  };
  return ns;
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  clearShardConfigCache();
  h.stubCalls = [];
  h.configCalls = [];
  h.resolveCalls = [];
  h.regionConfig = null;
  h.resolution = null;
});
afterEach(() => {
  vi.useRealTimers();
});

describe('constants', () => {
  it('pins the documented defaults', () => {
    expect(DEFAULT_REFRESH_TOKEN_SHARD_COUNT).toBe(4);
    expect(SHARD_CONFIG_CACHE_TTL_MS).toBe(10000);
    expect(MAX_PREVIOUS_GENERATIONS).toBe(5);
    expect(SHARD_CONFIG_KV_PREFIX).toBe('refresh-token-shards');
    expect(GLOBAL_CONFIG_KEY).toBe('__global__');
  });
});

describe('parseRefreshTokenJti', () => {
  it('parses the region-aware format', () => {
    expect(parseRefreshTokenJti('g12:wnam:7:rt_abc:def')).toEqual({
      generation: 12,
      shardIndex: 7,
      regionKey: 'wnam',
      randomPart: 'rt_abc:def',
      isLegacy: false,
      isRegionAware: true,
    });
  });

  it('parses the generation/shard format', () => {
    expect(parseRefreshTokenJti('v3_14_rt_x_y')).toEqual({
      generation: 3,
      shardIndex: 14,
      regionKey: null,
      randomPart: 'rt_x_y',
      isLegacy: false,
      isRegionAware: false,
    });
  });

  it('treats everything else as a legacy token', () => {
    for (const jti of [
      'rt_abc',
      'xg1:wnam:7:rt',
      'g1:wnam:x:rt',
      'v1_x_rt',
      'v1_2_',
      'g1:wnam:7:',
    ]) {
      expect(parseRefreshTokenJti(jti)).toEqual({
        generation: 0,
        shardIndex: null,
        regionKey: null,
        randomPart: jti,
        isLegacy: true,
        isRegionAware: false,
      });
    }
  });

  it('anchors both patterns at the start and the end', () => {
    expect(parseRefreshTokenJti('zv1_2_rt').isLegacy).toBe(true);
    expect(parseRefreshTokenJti('\ng1:wnam:7:rt').isLegacy).toBe(true);
    expect(parseRefreshTokenJti('v1_2_rt\n').isLegacy).toBe(true);
  });
});

describe('jti creation', () => {
  it('round-trips region-aware and legacy jtis', () => {
    const region = createRegionAwareRefreshTokenJti(1, 'wnam', 7, 'rt_abc');
    expect(region).toBe('g1:wnam:7:rt_abc');
    expect(parseRefreshTokenJti(region).regionKey).toBe('wnam');
    expect(createRefreshTokenJti(1, 7, 'rt_abc')).toBe('v1_7_rt_abc');
  });

  it('generates a random part with the rt_ prefix and a uuid', () => {
    const part = generateRefreshTokenRandomPart();
    expect(part).toMatch(
      /^rt_[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    );
    expect(generateRefreshTokenRandomPart()).not.toBe(part);
  });
});

describe('shard index', () => {
  const sha = (key: string) => createHash('sha256').update(key).digest().readUInt32BE(0);

  it('hashes userId:clientId with SHA-256 and takes the first four bytes', async () => {
    for (const [user, client, count] of [
      ['user-123', 'client-abc', 8],
      ['u', 'c', 4],
      ['ユーザー', 'client', 32],
      ['a:b', 'c', 7],
    ] as const) {
      expect(await getRefreshTokenShardIndex(user, client, count)).toBe(
        sha(`${user}:${client}`) % count
      );
    }
  });

  it('covers the high bit of the hash (unsigned)', async () => {
    // find a key whose first byte has the top bit set, so signed arithmetic would go negative
    let key = '';
    for (let i = 0; i < 1000; i++) {
      if (sha(`u${i}:c`) >= 0x80000000) {
        key = `u${i}`;
        break;
      }
    }
    expect(key).not.toBe('');
    const index = await getRefreshTokenShardIndex(key, 'c', 1000);
    expect(index).toBeGreaterThanOrEqual(0);
    expect(index).toBe(sha(`${key}:c`) % 1000);
  });

  it('computes the synchronous variant with a 32-bit string hash', () => {
    const reference = (key: string, count: number) => {
      let hash = 0;
      for (let i = 0; i < key.length; i++) {
        hash = (hash << 5) - hash + key.charCodeAt(i);
        hash = hash & hash;
      }
      return Math.abs(hash) % count;
    };
    for (const [user, client, count] of [
      ['user-123', 'client-abc', 8],
      ['a-much-longer-user-identifier-that-overflows', 'client-with-a-long-name', 16],
      ['', '', 5],
    ] as const) {
      expect(getRefreshTokenShardIndexSync(user, client, count)).toBe(
        reference(`${user}:${client}`, count)
      );
    }
    expect(getRefreshTokenShardIndexSync('x', 'y', 1)).toBe(0);
  });

  it('remaps an out-of-range shard index and rejects a non-positive count', () => {
    expect(remapRefreshTokenShardIndex(9, 4)).toBe(1);
    expect(remapRefreshTokenShardIndex(-9, 4)).toBe(1);
    expect(remapRefreshTokenShardIndex(3, 4)).toBe(3);
    expect(() => remapRefreshTokenShardIndex(1, 0)).toThrow(
      'Invalid shard count: must be greater than 0'
    );
    expect(() => remapRefreshTokenShardIndex(1, -2)).toThrow(
      'Invalid shard count: must be greater than 0'
    );
  });
});

describe('instance names', () => {
  it('builds region-aware names through the region helper', () => {
    expect(buildRegionAwareRefreshTokenInstanceName('default', 'wnam', 7)).toBe(
      'default:wnam:rft:7'
    );
  });

  it('uses the legacy name for generation 0 or without a shard index', () => {
    expect(buildRefreshTokenRotatorInstanceName('c1', 0, 3, 'tenant-a')).toBe(
      'tenant:tenant-a:refresh-rotator:c1'
    );
    expect(buildRefreshTokenRotatorInstanceName('c1', 2, null, 'tenant-a')).toBe(
      'tenant:tenant-a:refresh-rotator:c1'
    );
  });

  it('builds the sharded name and trims the tenant id', () => {
    expect(buildRefreshTokenRotatorInstanceName('c1', 1, 0, '  tenant-a  ')).toBe(
      'tenant:tenant-a:refresh-rotator:c1:v1:shard-0'
    );
  });

  it('requires a tenant id', () => {
    expect(() => buildRefreshTokenRotatorInstanceName('c1', 1, 1, '   ')).toThrow(
      'Refresh token rotator instance name requires tenantId'
    );
  });

  it('resolves the rotator id from the instance name', () => {
    const ns = makeNamespace();
    const env = { REFRESH_TOKEN_ROTATOR: ns } as unknown as Env;
    expect(getRefreshTokenRotatorId(env, 'c1', 2, 5, 't')).toEqual({
      id: 'tenant:t:refresh-rotator:c1:v2:shard-5',
    });
  });
});

describe('shard config kv key', () => {
  it('uses the bare key for the default tenant and a tenant-scoped key otherwise', () => {
    expect(buildShardConfigKvKey('c1', 'default')).toBe('refresh-token-shards:c1');
    expect(buildShardConfigKvKey(null, 'default')).toBe('refresh-token-shards:__global__');
    expect(buildShardConfigKvKey('c1', 'acme')).toBe('refresh-token-shards:tenant:acme:c1');
    expect(buildShardConfigKvKey(null, 'acme')).toBe('refresh-token-shards:tenant:acme:__global__');
  });

  it('rejects a blank tenant id', () => {
    expect(() => buildShardConfigKvKey('c1', '  ')).toThrow(
      'Refresh token shard config key requires tenantId'
    );
  });
});

describe('getRefreshTokenShardConfig', () => {
  it('requires a tenant id', async () => {
    await expect(getRefreshTokenShardConfig({} as Env, 'c', ' ')).rejects.toThrow(
      'Refresh token shard config requires tenantId'
    );
  });

  it('falls back to the default configuration without a kv binding', async () => {
    const config = await getRefreshTokenShardConfig({} as Env, 'c', 't');
    expect(config).toEqual({
      currentGeneration: 1,
      currentShardCount: 4,
      previousGenerations: [],
      updatedAt: NOW,
    });
  });

  it('prefers the client config, then the global one, then the default', async () => {
    const kv = makeKv({
      [buildShardConfigKvKey('c1', 'acme')]: cfg({ currentGeneration: 3 }),
      [buildShardConfigKvKey(null, 'acme')]: cfg({ currentGeneration: 9 }),
    });
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    expect((await getRefreshTokenShardConfig(env, 'c1', 'acme')).currentGeneration).toBe(3);
    expect((await getRefreshTokenShardConfig(env, 'other', 'acme')).currentGeneration).toBe(9);
    expect(kv.get).toHaveBeenCalledWith('refresh-token-shards:tenant:acme:c1', 'json');
    expect(kv.get).toHaveBeenCalledWith('refresh-token-shards:tenant:acme:__global__', 'json');
  });

  it('uses the KV binding when AUTHRIM_CONFIG is absent, and prefers AUTHRIM_CONFIG', async () => {
    const legacy = makeKv({ [buildShardConfigKvKey(null, 't')]: cfg({ currentGeneration: 4 }) });
    expect(
      (await getRefreshTokenShardConfig({ KV: legacy } as unknown as Env, 'c', 't'))
        .currentGeneration
    ).toBe(4);
    clearShardConfigCache();
    const primary = makeKv({ [buildShardConfigKvKey(null, 't')]: cfg({ currentGeneration: 6 }) });
    const env = { AUTHRIM_CONFIG: primary, KV: legacy } as unknown as Env;
    expect((await getRefreshTokenShardConfig(env, 'c', 't')).currentGeneration).toBe(6);
  });

  it('trims the tenant id for the key and the cache', async () => {
    const kv = makeKv({ [buildShardConfigKvKey(null, 'acme')]: cfg() });
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    await getRefreshTokenShardConfig(env, 'c', ' acme ');
    expect(kv.get).toHaveBeenCalledWith('refresh-token-shards:tenant:acme:c', 'json');
    await getRefreshTokenShardConfig(env, 'c', 'acme');
    expect(kv.get).toHaveBeenCalledTimes(2);
  });

  it('caches for ten seconds and reloads after the cache expires', async () => {
    const kv = makeKv({ [buildShardConfigKvKey(null, 't')]: cfg() });
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    await getRefreshTokenShardConfig(env, 'c', 't');
    expect(kv.get).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + SHARD_CONFIG_CACHE_TTL_MS - 1);
    await getRefreshTokenShardConfig(env, 'c', 't');
    expect(kv.get).toHaveBeenCalledTimes(2);
    vi.setSystemTime(NOW + SHARD_CONFIG_CACHE_TTL_MS);
    await getRefreshTokenShardConfig(env, 'c', 't');
    expect(kv.get).toHaveBeenCalledTimes(4);
  });

  it('keeps tenants and clients apart in the cache', async () => {
    const kv = makeKv({
      [buildShardConfigKvKey(null, 'a')]: cfg({ currentGeneration: 2 }),
      [buildShardConfigKvKey(null, 'b')]: cfg({ currentGeneration: 5 }),
    });
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    expect((await getRefreshTokenShardConfig(env, 'c', 'a')).currentGeneration).toBe(2);
    expect((await getRefreshTokenShardConfig(env, 'c', 'b')).currentGeneration).toBe(5);
    expect((await getRefreshTokenShardConfig(env, 'd', 'a')).currentGeneration).toBe(2);
    expect(kv.get).toHaveBeenCalledTimes(6);
  });

  it('does not cache a failed load', async () => {
    const kv = makeKv({ [buildShardConfigKvKey(null, 't')]: { currentGeneration: 0 } });
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    await expect(getRefreshTokenShardConfig(env, 'c', 't')).rejects.toThrow(
      'refresh_token_shard_config_invalid'
    );
    kv.data.set(buildShardConfigKvKey(null, 't'), JSON.stringify(cfg()));
    expect((await getRefreshTokenShardConfig(env, 'c', 't')).currentGeneration).toBe(2);
  });

  describe('validation', () => {
    const bad: Array<[string, unknown]> = [
      ['null-like scalar', 5],
      ['an array', []],
      ['generation 0', cfg({ currentGeneration: 0 })],
      ['fractional generation', cfg({ currentGeneration: 1.5 })],
      ['unsafe generation', cfg({ currentGeneration: Number.MAX_SAFE_INTEGER + 2 })],
      ['shard count 0', cfg({ currentShardCount: 0 })],
      ['fractional shard count', cfg({ currentShardCount: 2.5 })],
      ['missing previous generations', { ...cfg(), previousGenerations: undefined }],
      [
        'too many previous generations',
        cfg({
          previousGenerations: Array.from({ length: 6 }, (_, i) => ({
            generation: i + 1,
            shardCount: 1,
          })),
        }),
      ],
      ['null previous entry', cfg({ previousGenerations: [null as never] })],
      ['previous generation 0', cfg({ previousGenerations: [{ generation: 0, shardCount: 1 }] })],
      [
        'previous fractional generation',
        cfg({ previousGenerations: [{ generation: 1.5, shardCount: 1 }] }),
      ],
      ['previous shard count 0', cfg({ previousGenerations: [{ generation: 1, shardCount: 0 }] })],
      [
        'previous fractional shard count',
        cfg({ previousGenerations: [{ generation: 1, shardCount: 1.5 }] }),
      ],
      [
        'previous deprecatedAt not finite',
        cfg({
          previousGenerations: [{ generation: 1, shardCount: 1, deprecatedAt: 'x' as never }],
        }),
      ],
      ['updatedAt not a number', { ...cfg(), updatedAt: '1' }],
      ['updatedAt not finite', cfg({ updatedAt: Number.POSITIVE_INFINITY })],
    ];

    it.each(bad)('rejects %s', async (_name, value) => {
      const kv = makeKv({ [buildShardConfigKvKey(null, 't')]: value });
      const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
      await expect(getRefreshTokenShardConfig(env, 'c', 't')).rejects.toThrow(
        'refresh_token_shard_config_invalid'
      );
    });

    it('accepts boundary values', async () => {
      const edge = cfg({
        currentGeneration: 1,
        currentShardCount: 1,
        previousGenerations: Array.from({ length: 5 }, (_, i) => ({
          generation: i + 1,
          shardCount: 1,
          ...(i === 0 ? { deprecatedAt: 0 } : {}),
        })),
        updatedAt: 0,
      });
      const kv = makeKv({ [buildShardConfigKvKey(null, 't')]: edge });
      const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
      expect(await getRefreshTokenShardConfig(env, 'c', 't')).toEqual(edge);
    });
  });
});

describe('saveRefreshTokenShardConfig', () => {
  it('needs a kv binding and a tenant id', async () => {
    await expect(saveRefreshTokenShardConfig({} as Env, 'c', cfg(), 't')).rejects.toThrow(
      'KV binding not available (AUTHRIM_CONFIG or KV)'
    );
    const env = { AUTHRIM_CONFIG: makeKv() } as unknown as Env;
    await expect(saveRefreshTokenShardConfig(env, 'c', cfg(), ' ')).rejects.toThrow(
      'Refresh token shard config save requires tenantId'
    );
  });

  it('validates before writing', async () => {
    const kv = makeKv();
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    await expect(
      saveRefreshTokenShardConfig(env, 'c', cfg({ currentShardCount: 0 }), 't')
    ).rejects.toThrow('refresh_token_shard_config_invalid');
    expect(kv.put).not.toHaveBeenCalled();
  });

  it('writes to the client key, or to the global key for null, using the KV fallback', async () => {
    const kv = makeKv();
    const env = { KV: kv } as unknown as Env;
    await saveRefreshTokenShardConfig(env, 'c1', cfg(), ' acme ');
    await saveRefreshTokenShardConfig(env, null, cfg({ currentGeneration: 3 }), 'default');
    expect(kv.put).toHaveBeenNthCalledWith(
      1,
      'refresh-token-shards:tenant:acme:c1',
      JSON.stringify(cfg())
    );
    expect(kv.put).toHaveBeenNthCalledWith(
      2,
      'refresh-token-shards:__global__',
      JSON.stringify(cfg({ currentGeneration: 3 }))
    );
  });

  it('prefers AUTHRIM_CONFIG over KV when saving', async () => {
    const primary = makeKv();
    const legacy = makeKv();
    const env = { AUTHRIM_CONFIG: primary, KV: legacy } as unknown as Env;
    await saveRefreshTokenShardConfig(env, 'c', cfg(), 't');
    expect(primary.put).toHaveBeenCalledTimes(1);
    expect(legacy.put).not.toHaveBeenCalled();
  });

  it('drops only that client from the cache when a client config is saved', async () => {
    const kv = makeKv({ [buildShardConfigKvKey(null, 't')]: cfg({ currentGeneration: 2 }) });
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    await getRefreshTokenShardConfig(env, 'a', 't');
    await getRefreshTokenShardConfig(env, 'b', 't');
    expect(kv.get).toHaveBeenCalledTimes(4);

    await saveRefreshTokenShardConfig(env, 'a', cfg({ currentGeneration: 7 }), 't');
    expect((await getRefreshTokenShardConfig(env, 'a', 't')).currentGeneration).toBe(7);
    expect(kv.get).toHaveBeenCalledTimes(6);
    await getRefreshTokenShardConfig(env, 'b', 't');
    expect(kv.get).toHaveBeenCalledTimes(6);
  });

  it('drops every client of the tenant, and no other tenant, when the global config is saved', async () => {
    const kv = makeKv({
      [buildShardConfigKvKey(null, 't')]: cfg({ currentGeneration: 2 }),
      [buildShardConfigKvKey(null, 'tx')]: cfg({ currentGeneration: 2 }),
    });
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    await getRefreshTokenShardConfig(env, 'a', 't');
    await getRefreshTokenShardConfig(env, 'b', 't');
    await getRefreshTokenShardConfig(env, 'a', 'tx');
    expect(kv.get).toHaveBeenCalledTimes(6);

    await saveRefreshTokenShardConfig(env, null, cfg({ currentGeneration: 8 }), 't');
    expect((await getRefreshTokenShardConfig(env, 'a', 't')).currentGeneration).toBe(8);
    expect((await getRefreshTokenShardConfig(env, 'b', 't')).currentGeneration).toBe(8);
    expect(kv.get).toHaveBeenCalledTimes(10);
    await getRefreshTokenShardConfig(env, 'a', 'tx');
    expect(kv.get).toHaveBeenCalledTimes(10);
  });

  it('waits for the kv write before resolving', async () => {
    let finish: (() => void) | undefined;
    const kv = makeKv();
    kv.put.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        })
    );
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    let done = false;
    const saving = saveRefreshTokenShardConfig(env, 'c', cfg(), 't').then(() => {
      done = true;
    });
    await Promise.resolve();
    await Promise.resolve();
    expect(done).toBe(false);
    finish?.();
    await saving;
    expect(done).toBe(true);
  });

  it('forgets in-flight read epochs when the cache is cleared', async () => {
    let release: (() => void) | undefined;
    const kv = makeKv({ [buildShardConfigKvKey(null, 't')]: cfg({ currentGeneration: 2 }) });
    const original = kv.get.getMockImplementation()!;
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    // a save bumps the epoch of this client to 1
    await saveRefreshTokenShardConfig(env, 'c', cfg({ currentGeneration: 3 }), 't');
    kv.get.mockImplementationOnce(async (key: string) => {
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return original(key);
    });
    const inFlight = getRefreshTokenShardConfig(env, 'c', 't');
    await Promise.resolve();
    clearShardConfigCache();
    release?.();
    await inFlight;
    kv.get.mockClear();
    // the read that started before the clear must not have been cached
    await getRefreshTokenShardConfig(env, 'c', 't');
    expect(kv.get).toHaveBeenCalledTimes(2);
  });

  it('does not let a read that began before a clear re-cache when no epoch existed yet', async () => {
    let release: (() => void) | undefined;
    const kv = makeKv({ [buildShardConfigKvKey(null, 't')]: cfg({ currentGeneration: 2 }) });
    const original = kv.get.getMockImplementation()!;
    kv.get.mockImplementationOnce(async (key: string) => {
      const before = await original(key);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return before;
    });
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    const stale = getRefreshTokenShardConfig(env, 'c', 't');
    await Promise.resolve();
    // save + clear while the first read is pending: the epoch map restarts from empty
    await saveRefreshTokenShardConfig(env, 'c', cfg({ currentGeneration: 9 }), 't');
    clearShardConfigCache();
    release?.();
    expect((await stale).currentGeneration).toBe(2);
    expect((await getRefreshTokenShardConfig(env, 'c', 't')).currentGeneration).toBe(9);
  });

  it('keeps an in-flight read from re-populating the cache after a save', async () => {
    let release: (() => void) | undefined;
    const kv = makeKv({ [buildShardConfigKvKey(null, 't')]: cfg({ currentGeneration: 2 }) });
    const original = kv.get.getMockImplementation()!;
    kv.get.mockImplementationOnce(async (key: string) => {
      // the value as it was when the read began: the save below must not leak into it
      const before = await original(key);
      await new Promise<void>((resolve) => {
        release = resolve;
      });
      return before;
    });
    const env = { AUTHRIM_CONFIG: kv } as unknown as Env;
    const stale = getRefreshTokenShardConfig(env, 'c', 't');
    await Promise.resolve();
    await saveRefreshTokenShardConfig(env, 'c', cfg({ currentGeneration: 9 }), 't');
    release?.();
    // the read that began before the save sees the old state...
    expect((await stale).currentGeneration).toBe(2);
    // ...but must not be what the next reader gets
    expect((await getRefreshTokenShardConfig(env, 'c', 't')).currentGeneration).toBe(9);
  });
});

describe('generations', () => {
  it('creates the next generation and keeps the previous ones, newest first', () => {
    const next = createNewGeneration(cfg(), 16, 'admin-1');
    expect(next).toEqual({
      currentGeneration: 3,
      currentShardCount: 16,
      previousGenerations: [
        { generation: 2, shardCount: 8, deprecatedAt: NOW },
        { generation: 1, shardCount: 4, deprecatedAt: 5 },
      ],
      updatedAt: NOW,
      updatedBy: 'admin-1',
    });
    expect(createNewGeneration(cfg(), 2).updatedBy).toBeUndefined();
  });

  it('keeps at most five previous generations, dropping the oldest', () => {
    const many = cfg({
      previousGenerations: Array.from({ length: 5 }, (_, i) => ({
        generation: 5 - i,
        shardCount: i + 1,
      })),
    });
    const next = createNewGeneration(many, 4);
    expect(next.previousGenerations).toHaveLength(5);
    expect(next.previousGenerations.map((g) => g.generation)).toEqual([2, 5, 4, 3, 2]);
  });

  it('finds the shard count of the current, a previous or the legacy generation', () => {
    const config = cfg();
    expect(findGenerationShardCount(config, 2)).toBe(8);
    expect(findGenerationShardCount(config, 1)).toBe(4);
    expect(findGenerationShardCount(config, 0)).toBe(1);
    expect(findGenerationShardCount(config, 7)).toBeNull();
    // a configured generation 0 entry wins over the legacy default
    expect(
      findGenerationShardCount(cfg({ previousGenerations: [{ generation: 0, shardCount: 6 }] }), 0)
    ).toBe(6);
  });
});

describe('routing', () => {
  const env = () => {
    const ns = makeNamespace();
    return { ns, env: { REFRESH_TOKEN_ROTATOR: ns } as unknown as Env };
  };

  it('routes a region-aware token through the region stub', () => {
    const { ns, env: e } = env();
    const result = routeRefreshTokenWithRegion(e, 'g1:wnam:7:rt_a', 'c1', ' tenant-a ');
    expect(h.stubCalls).toEqual([[ns, 'tenant-a:wnam:rft:7', 'wnam']]);
    expect(result).toEqual({
      stub: { regionStub: 'tenant-a:wnam:rft:7', region: 'wnam' },
      shardIndex: 7,
      instanceName: 'tenant-a:wnam:rft:7',
      regionKey: 'wnam',
      isRegionAware: true,
      isLegacy: false,
    });
  });

  it('routes shard 0 of a region-aware token as region-aware', () => {
    const { env: e } = env();
    expect(routeRefreshTokenWithRegion(e, 'g1:wnam:0:rt', 'c1', 't')).toMatchObject({
      shardIndex: 0,
      isRegionAware: true,
      instanceName: 't:wnam:rft:0',
    });
  });

  it('routes a generation/shard token to its rotator instance', () => {
    const { ns, env: e } = env();
    const result = routeRefreshTokenWithRegion(e, 'v2_3_rt', 'c1', 't');
    expect(ns.calls).toEqual(['tenant:t:refresh-rotator:c1:v2:shard-3']);
    expect(result).toEqual({
      stub: { stubFor: 'tenant:t:refresh-rotator:c1:v2:shard-3' },
      shardIndex: 3,
      instanceName: 'tenant:t:refresh-rotator:c1:v2:shard-3',
      regionKey: null,
      isRegionAware: false,
      isLegacy: false,
    });
    expect(h.stubCalls).toEqual([]);
  });

  it('routes a legacy token to the per-client rotator and flags it as legacy', () => {
    const { env: e } = env();
    expect(routeRefreshTokenWithRegion(e, 'rt_legacy', 'c1', 't')).toEqual({
      stub: { stubFor: 'tenant:t:refresh-rotator:c1' },
      shardIndex: null,
      instanceName: 'tenant:t:refresh-rotator:c1',
      regionKey: null,
      isRegionAware: false,
      isLegacy: true,
    });
  });

  it('requires a tenant id for routing', () => {
    const { env: e } = env();
    expect(() => routeRefreshTokenWithRegion(e, 'rt', 'c1', ' ')).toThrow(
      'Refresh token routing requires tenantId'
    );
    expect(() => routeRefreshToken(e, 'rt', 'c1', '')).toThrow(
      'Refresh token routing requires tenantId'
    );
  });

  it('returns only the stub from routeRefreshToken', () => {
    const { env: e } = env();
    expect(routeRefreshToken(e, 'v1_2_rt', 'c1', 't')).toEqual({
      stubFor: 'tenant:t:refresh-rotator:c1:v1:shard-2',
    });
  });

  it('describes the routing of each token format', () => {
    expect(getRefreshTokenRoutingInfo('g3:apac:5:rt', 'c1', ' t ')).toEqual({
      generation: 3,
      shardIndex: 5,
      regionKey: 'apac',
      instanceName: 't:apac:rft:5',
      isLegacy: false,
      isRegionAware: true,
    });
    expect(getRefreshTokenRoutingInfo('g3:apac:0:rt', 'c1', 't').instanceName).toBe('t:apac:rft:0');
    expect(getRefreshTokenRoutingInfo('v1_4_rt', 'c1', 't')).toEqual({
      generation: 1,
      shardIndex: 4,
      regionKey: null,
      instanceName: 'tenant:t:refresh-rotator:c1:v1:shard-4',
      isLegacy: false,
      isRegionAware: false,
    });
    expect(getRefreshTokenRoutingInfo('rt_old', 'c1', 't')).toEqual({
      generation: 0,
      shardIndex: null,
      regionKey: null,
      instanceName: 'tenant:t:refresh-rotator:c1',
      isLegacy: true,
      isRegionAware: false,
    });
    expect(() => getRefreshTokenRoutingInfo('rt', 'c1', ' ')).toThrow(
      'Refresh token routing info requires tenantId'
    );
  });
});

describe('generateRegionAwareRefreshTokenJti', () => {
  it('builds a region-aware jti from the resolved shard', async () => {
    h.regionConfig = { marker: 'config' };
    h.resolution = { generation: 4, regionKey: 'enam', shardIndex: 9 };
    const result = await generateRegionAwareRefreshTokenJti({} as Env, 'user-1', 'client-1', ' t ');
    expect(h.configCalls).toEqual([[{}, 't']]);
    expect(h.resolveCalls).toEqual([[h.regionConfig, 'user-1:client-1']]);
    expect(result.jti).toMatch(/^g4:enam:9:rt_[0-9a-f-]{36}$/);
    expect(result).toMatchObject({
      generation: 4,
      shardIndex: 9,
      regionKey: 'enam',
      instanceName: 't:enam:rft:9',
    });
  });

  it('requires a tenant id', async () => {
    await expect(generateRegionAwareRefreshTokenJti({} as Env, 'u', 'c', ' ')).rejects.toThrow(
      'Refresh token JTI generation requires tenantId'
    );
    expect(h.configCalls).toEqual([]);
  });
});
