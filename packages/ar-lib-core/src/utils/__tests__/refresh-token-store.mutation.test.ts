/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-argument */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../types/env';

const h = vi.hoisted(() => ({
  settings: {},
  settingsCalls: [] as unknown[][],
  logs: { error: [] as unknown[][], debug: [] as unknown[][] },
  moduleNames: [] as string[],
}));

vi.mock('../../services/effective-settings', () => ({
  resolveEffectiveSettings: async (...args: unknown[]) => {
    h.settingsCalls.push(args);
    return h.settings;
  },
}));
vi.mock('../logger', () => ({
  createLogger: () => ({
    module: (name: string) => {
      h.moduleNames.push(name);
      return {
        error: (...args: unknown[]) => h.logs.error.push(args),
        debug: (...args: unknown[]) => h.logs.debug.push(args),
        info: () => {},
        warn: () => {},
      };
    },
  }),
}));

import { deleteRefreshToken, getRefreshToken, storeRefreshToken } from '../refresh-token-store';

const NOW = 1_800_000_000_000;

function makeEnv(stub: Record<string, unknown>) {
  const names: string[] = [];
  const ns = {
    names,
    idFromName: vi.fn((name: string) => {
      names.push(name);
      return { id: name };
    }),
    get: vi.fn(() => stub),
  };
  return { ns, env: { REFRESH_TOKEN_ROTATOR: ns } as unknown as Env };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  h.settings = {};
  h.settingsCalls = [];
  h.logs = { error: [], debug: [] };
});
afterEach(() => {
  vi.useRealTimers();
});

const DATA = { client_id: 'c1', sub: 'user-1', scope: 'openid profile' } as any;

it('logs under the REFRESH_TOKEN_STORE module', () => {
  expect(h.moduleNames).toEqual(['REFRESH_TOKEN_STORE']);
});

describe('storeRefreshToken', () => {
  it('requires the rotator binding', async () => {
    await expect(storeRefreshToken({} as Env, 'rt_a', DATA, 't')).rejects.toThrow(
      'REFRESH_TOKEN_ROTATOR Durable Object not available'
    );
  });

  it('creates a legacy family on the per-client rotator with the default lifetime', async () => {
    const createFamilyRpc = vi.fn(async () => undefined);
    const { ns, env } = makeEnv({ createFamilyRpc });
    await storeRefreshToken(env, 'rt_legacy', DATA, 'tenant-a');
    expect(ns.names).toEqual(['tenant:tenant-a:refresh-rotator:c1']);
    expect(createFamilyRpc).toHaveBeenCalledTimes(1);
    expect(createFamilyRpc).toHaveBeenCalledWith({
      jti: 'rt_legacy',
      userId: 'user-1',
      clientId: 'c1',
      scope: 'openid profile',
      ttl: 7776000,
      tenantId: 'tenant-a',
    });
    expect(h.settingsCalls).toEqual([[env, 'oauth', { tenantId: 'tenant-a', clientId: 'c1' }]]);
  });

  it('routes a sharded jti to its shard and passes generation and shard', async () => {
    const createFamilyRpc = vi.fn(async () => undefined);
    const { ns, env } = makeEnv({ createFamilyRpc });
    await storeRefreshToken(env, 'v2_3_rt', DATA, 't');
    expect(ns.names).toEqual(['tenant:t:refresh-rotator:c1:v2:shard-3']);
    expect(createFamilyRpc).toHaveBeenCalledWith(
      expect.objectContaining({ generation: 2, shardIndex: 3 })
    );
  });

  it('passes shard 0 of a sharded jti', async () => {
    const createFamilyRpc = vi.fn(async () => undefined);
    const { env } = makeEnv({ createFamilyRpc });
    await storeRefreshToken(env, 'v1_0_rt', DATA, 't');
    expect(createFamilyRpc).toHaveBeenCalledWith(
      expect.objectContaining({ generation: 1, shardIndex: 0 })
    );
  });

  it('omits generation and shard for a generation 0 jti', async () => {
    const createFamilyRpc = vi.fn(async () => undefined);
    const { env } = makeEnv({ createFamilyRpc });
    await storeRefreshToken(env, 'v0_4_rt', DATA, 't');
    expect(createFamilyRpc.mock.calls[0][0]).not.toHaveProperty('generation');
    expect(createFamilyRpc.mock.calls[0][0]).not.toHaveProperty('shardIndex');
  });

  it('forwards the optional audience and auth context only when present', async () => {
    const createFamilyRpc = vi.fn(async () => undefined);
    const { env } = makeEnv({ createFamilyRpc });
    await storeRefreshToken(
      env,
      'rt_a',
      { ...DATA, resource_aud: 'https://api', auth_context: { acr: 'x' } },
      't'
    );
    expect(createFamilyRpc.mock.calls[0][0]).toMatchObject({
      resourceAudience: 'https://api',
      authContext: { acr: 'x' },
    });
    await storeRefreshToken(env, 'rt_b', DATA, 't');
    expect(createFamilyRpc.mock.calls[1][0]).not.toHaveProperty('resourceAudience');
    expect(createFamilyRpc.mock.calls[1][0]).not.toHaveProperty('authContext');
  });

  it('uses an empty scope when the token has none', async () => {
    const createFamilyRpc = vi.fn(async () => undefined);
    const { env } = makeEnv({ createFamilyRpc });
    await storeRefreshToken(env, 'rt_a', { client_id: 'c1', sub: 'u' } as any, 't');
    expect(createFamilyRpc.mock.calls[0][0].scope).toBe('');
  });

  it('uses the configured lifetime when it is a positive safe integer', async () => {
    const createFamilyRpc = vi.fn(async () => undefined);
    const { env } = makeEnv({ createFamilyRpc });
    for (const ttl of [1, 3600]) {
      h.settings = { 'oauth.refresh_token_expiry': ttl };
      await storeRefreshToken(env, 'rt_a', DATA, 't');
      expect(createFamilyRpc.mock.calls.at(-1)?.[0].ttl).toBe(ttl);
    }
  });

  it('falls back to 90 days for a missing, non-numeric or invalid lifetime', async () => {
    const createFamilyRpc = vi.fn(async () => undefined);
    const { env } = makeEnv({ createFamilyRpc });
    for (const bad of [
      undefined,
      '3600',
      0,
      -5,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.MAX_SAFE_INTEGER + 2,
    ]) {
      h.settings = { 'oauth.refresh_token_expiry': bad };
      await storeRefreshToken(env, 'rt_a', DATA, 't');
      expect(createFamilyRpc.mock.calls.at(-1)?.[0].ttl).toBe(7776000);
    }
  });

  it('propagates a rotator failure', async () => {
    const { env } = makeEnv({
      createFamilyRpc: vi.fn(async () => {
        throw new Error('boom');
      }),
    });
    await expect(storeRefreshToken(env, 'rt_a', DATA, 't')).rejects.toThrow('boom');
  });
});

describe('getRefreshToken', () => {
  const family = {
    allowed_scope: 'openid',
    resource_aud: 'https://api',
    expires_at: NOW + 60_000,
  } as Record<string, unknown>;

  it('requires the rotator binding', async () => {
    await expect(getRefreshToken({} as Env, 'u', 1, 'c', 'rt', 't')).rejects.toThrow(
      'REFRESH_TOKEN_ROTATOR Durable Object not available'
    );
  });

  it('validates against the shard of the jti with the caller identity', async () => {
    const validateRpc = vi.fn(async () => ({ valid: true, family }));
    const { ns, env } = makeEnv({ validateRpc });
    await getRefreshToken(env, 'user-1', 4, 'c1', 'v2_5_rt', 'tenant-a');
    expect(ns.names).toEqual(['tenant:tenant-a:refresh-rotator:c1:v2:shard-5']);
    expect(validateRpc).toHaveBeenCalledWith('user-1', 4, 'c1', 'v2_5_rt');
  });

  it('maps a valid family to refresh token data', async () => {
    const { env } = makeEnv({ validateRpc: async () => ({ valid: true, family }) });
    expect(await getRefreshToken(env, 'user-1', 1, 'c1', 'rt_a', 't')).toEqual({
      jti: 'rt_a',
      client_id: 'c1',
      sub: 'user-1',
      scope: 'openid',
      resource_aud: 'https://api',
      iat: Math.floor(NOW / 1000),
      exp: Math.floor((NOW + 60_000) / 1000),
      familyId: 'user-1:c1',
      // A0: a family without a bound (pre-A0 or unversioned) reads as 'none', never undefined.
      family_revocation_bound_at_ms: 'none',
    });
  });

  it('includes the family evidence fields that have the right type', async () => {
    const full = {
      ...family,
      auth_context: { acr: 'urn:x' },
      created_at: 1234,
      consent_generation: 3,
      release_approval: [{ a: 1 }],
      issued_subject: 'pairwise-1',
    };
    const { env } = makeEnv({ validateRpc: async () => ({ valid: true, family: full }) });
    expect(await getRefreshToken(env, 'u', 1, 'c1', 'rt_a', 't')).toMatchObject({
      auth_context: { acr: 'urn:x' },
      family_created_at: 1234,
      family_consent_generation: 3,
      family_release_approval: [{ a: 1 }],
      family_issued_subject: 'pairwise-1',
    });
  });

  it('keeps zero-valued numeric evidence and an empty release approval', async () => {
    const zero = { ...family, created_at: 0, consent_generation: 0, release_approval: [] };
    const { env } = makeEnv({ validateRpc: async () => ({ valid: true, family: zero }) });
    const result = await getRefreshToken(env, 'u', 1, 'c1', 'rt_a', 't');
    expect(result).toMatchObject({
      family_created_at: 0,
      family_consent_generation: 0,
      family_release_approval: [],
    });
  });

  it('drops evidence fields of the wrong type', async () => {
    const wrong = {
      ...family,
      auth_context: null,
      created_at: '1',
      consent_generation: '2',
      release_approval: 'x',
      issued_subject: 5,
    };
    const { env } = makeEnv({ validateRpc: async () => ({ valid: true, family: wrong }) });
    const result = await getRefreshToken(env, 'u', 1, 'c1', 'rt_a', 't');
    for (const key of [
      'auth_context',
      'family_created_at',
      'family_consent_generation',
      'family_release_approval',
      'family_issued_subject',
    ]) {
      expect(result).not.toHaveProperty(key);
    }
  });

  it('uses an empty scope and the current time when the family has no scope or expiry', async () => {
    const bare = { resource_aud: undefined, expires_at: undefined };
    const { env } = makeEnv({ validateRpc: async () => ({ valid: true, family: bare }) });
    const result = await getRefreshToken(env, 'u', 1, 'c1', 'rt_a', 't');
    expect(result?.scope).toBe('');
    expect(result?.exp).toBe(Math.floor(NOW / 1000));
  });

  it('returns null for an invalid result or a missing family', async () => {
    for (const result of [
      { valid: false, family },
      { valid: true, family: undefined },
      { valid: false },
    ]) {
      const { env } = makeEnv({ validateRpc: async () => result });
      expect(await getRefreshToken(env, 'u', 1, 'c1', 'rt_a', 't')).toBeNull();
    }
  });

  it('logs and rethrows when validation throws, so a read failure is not read as an invalid token', async () => {
    const failure = new Error('rpc down');
    const { env } = makeEnv({
      validateRpc: async () => {
        throw failure;
      },
    });
    await expect(getRefreshToken(env, 'u', 1, 'c1', 'rt_a', 't')).rejects.toBe(failure);
    expect(h.logs.error).toEqual([['Failed to get refresh token', {}, failure]]);
  });
});

describe('deleteRefreshToken', () => {
  it('requires the rotator binding', async () => {
    await expect(deleteRefreshToken({} as Env, 'rt', 'c', 't')).rejects.toThrow(
      'REFRESH_TOKEN_ROTATOR Durable Object not available'
    );
  });

  it('revokes the family by jti on the shard of the jti', async () => {
    const revokeByJtiRpc = vi.fn(async () => undefined);
    const { ns, env } = makeEnv({ revokeByJtiRpc });
    await deleteRefreshToken(env, 'v3_2_rt', 'c1', 'tenant-a');
    expect(ns.names).toEqual(['tenant:tenant-a:refresh-rotator:c1:v3:shard-2']);
    expect(revokeByJtiRpc).toHaveBeenCalledWith('v3_2_rt', 'Token revocation requested');
    expect(h.logs.debug).toEqual([]);
  });

  it('treats an already-revoked jti (RPC resolves false) as success', async () => {
    const { env } = makeEnv({ revokeByJtiRpc: async () => false });
    await expect(deleteRefreshToken(env, 'rt_a', 'c1', 't')).resolves.toBeUndefined();
  });

  it('propagates a revoke failure instead of reporting success', async () => {
    const { env } = makeEnv({
      revokeByJtiRpc: async () => {
        throw new Error('DO unavailable');
      },
    });
    await expect(deleteRefreshToken(env, 'rt_a', 'c1', 't')).rejects.toThrow('DO unavailable');
  });
});
