/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument */
import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../db/adapter';
import { sqliteAdapter } from '../../repositories/__tests__/sqlite-core-schema';
import type { Env } from '../../types/env';
import { clearShardConfigCache } from '../../utils/refresh-token-sharding';
import {
  createRefreshTokenFamily,
  getRefreshTokenRotatorStubByJti,
  revokeUserRefreshTokenFamilies,
} from '../refresh-token-family-store';

const NOW = 1_800_000_000_000;

function makeEnv(kvConfig?: Record<string, unknown>) {
  const created: any[] = [];
  const revoked: Array<{ instance: string; userId: string; reason: string }> = [];
  const ns = {
    names: [] as string[],
    idFromName: vi.fn((name: string) => {
      ns.names.push(name);
      return name;
    }),
    get: vi.fn((id: string) => {
      const instance = id;
      return {
        instance,
        createFamilyRpc: vi.fn(async (request: any) => {
          created.push(request);
          return { version: 1, newJti: request.jti, expiresIn: request.ttl, allowedScope: 'x' };
        }),
        revokeFamilyRpc: vi.fn(async (userId: string, reason: string) => {
          if (failOn.has(instance)) throw new Error('revoke failed');
          revoked.push({ instance, userId, reason });
        }),
      };
    }),
  };
  const failOn = new Set<string>();
  const env = {
    REFRESH_TOKEN_ROTATOR: ns,
    ...(kvConfig ? { AUTHRIM_CONFIG: { get: vi.fn(async () => kvConfig), put: vi.fn() } } : {}),
  } as unknown as Env;
  return { env, ns, created, revoked, failOn };
}

let db: DatabaseSync;
let adapter: DatabaseAdapter;

beforeEach(() => {
  clearShardConfigCache();
  const made = sqliteAdapter('core');
  db = made.db;
  adapter = made.adapter;
  for (const id of ['u1', 'u2']) {
    db.prepare('INSERT INTO users_core (id, created_at, updated_at) VALUES (?, 0, 0)').run(id);
  }
});

function seed(
  rows: Array<{
    jti: string;
    client_id?: string;
    user_id?: string;
    tenant_id?: string;
    is_revoked?: number;
    expires_at?: number;
  }>
) {
  for (const r of rows) {
    db.prepare(
      `INSERT INTO user_token_families (jti, tenant_id, user_id, client_id, generation, expires_at, is_revoked)
       VALUES (?, ?, ?, ?, 1, ?, ?)`
    ).run(
      r.jti,
      r.tenant_id ?? 't1',
      r.user_id ?? 'u1',
      r.client_id ?? 'c1',
      r.expires_at ?? NOW,
      r.is_revoked ?? 0
    );
  }
}
const revokedFlags = () =>
  Object.fromEntries(
    (db.prepare('SELECT jti, is_revoked FROM user_token_families').all() as any[]).map((r) => [
      r.jti,
      r.is_revoked,
    ])
  );

describe('getRefreshTokenRotatorStubByJti', () => {
  it('requires a tenant id before anything else', () => {
    expect(() => getRefreshTokenRotatorStubByJti({} as Env, 'c1', 'rt', '  ')).toThrow(
      'Refresh token rotator lookup requires tenantId'
    );
  });

  it('requires the rotator binding', () => {
    expect(() => getRefreshTokenRotatorStubByJti({} as Env, 'c1', 'rt', 't')).toThrow(
      'REFRESH_TOKEN_ROTATOR Durable Object not available'
    );
  });

  it('resolves a sharded jti to its instance and echoes the routing', () => {
    const { env, ns } = makeEnv();
    const { stub, resolution } = getRefreshTokenRotatorStubByJti(env, 'c1', 'v2_5_rt_x', ' t ');
    expect(ns.names).toEqual(['tenant:t:refresh-rotator:c1:v2:shard-5']);
    expect((stub as any).instance).toBe('tenant:t:refresh-rotator:c1:v2:shard-5');
    expect(resolution).toEqual({
      instanceName: 'tenant:t:refresh-rotator:c1:v2:shard-5',
      generation: 2,
      shardIndex: 5,
      tenantId: 't',
      jti: 'v2_5_rt_x',
    });
  });

  it('resolves a legacy jti to the per-client instance', () => {
    const { env } = makeEnv();
    expect(getRefreshTokenRotatorStubByJti(env, 'c1', 'rt_old', 't').resolution).toEqual({
      instanceName: 'tenant:t:refresh-rotator:c1',
      generation: 0,
      shardIndex: null,
      tenantId: 't',
      jti: 'rt_old',
    });
  });
});

describe('createRefreshTokenFamily', () => {
  const input = {
    userId: 'user-1',
    clientId: 'c1',
    scope: 'openid',
    ttl: 3600,
    tenantId: 't1',
  };
  const shardOf = (user: string, client: string, count: number) =>
    createHash('sha256').update(`${user}:${client}`).digest().readUInt32BE(0) % count;

  it('requires the rotator binding', async () => {
    await expect(createRefreshTokenFamily({} as Env, input)).rejects.toThrow(
      'REFRESH_TOKEN_ROTATOR Durable Object not available'
    );
  });

  it('creates the family on the shard picked from the configured generation', async () => {
    const { env, ns, created } = makeEnv({
      currentGeneration: 3,
      currentShardCount: 8,
      previousGenerations: [],
      updatedAt: 1,
    });
    const shard = shardOf('user-1', 'c1', 8);
    const result = await createRefreshTokenFamily(env, input);
    expect(result.jti).toMatch(new RegExp(`^v3_${shard}_rt_[0-9a-f-]{36}$`));
    expect(ns.names).toEqual([`tenant:t1:refresh-rotator:c1:v3:shard-${shard}`]);
    expect(created).toEqual([
      {
        jti: result.jti,
        userId: 'user-1',
        clientId: 'c1',
        scope: 'openid',
        ttl: 3600,
        tenantId: 't1',
        generation: 3,
        shardIndex: shard,
      },
    ]);
    expect(result.family).toEqual({
      version: 1,
      newJti: result.jti,
      expiresIn: 3600,
      allowedScope: 'x',
    });
    expect(result.resolution).toEqual({
      instanceName: `tenant:t1:refresh-rotator:c1:v3:shard-${shard}`,
      generation: 3,
      shardIndex: shard,
      tenantId: 't1',
      jti: result.jti,
    });
  });

  it('falls back to generation 1 with four shards when nothing is configured', async () => {
    const { env, created } = makeEnv();
    const result = await createRefreshTokenFamily(env, input);
    expect(created[0]).toMatchObject({ generation: 1, shardIndex: shardOf('user-1', 'c1', 4) });
    expect(result.resolution.generation).toBe(1);
  });

  it('forwards the optional fields when they are set', async () => {
    const { env, created } = makeEnv();
    await createRefreshTokenFamily(env, {
      ...input,
      resourceAudience: ['https://a', 'https://b'],
      authContext: { acr: 'x' },
      consentGeneration: 0,
      releaseApproval: [],
      issuedSubject: '',
    });
    expect(created[0]).toMatchObject({
      resourceAudience: ['https://a', 'https://b'],
      authContext: { acr: 'x' },
      consentGeneration: 0,
      releaseApproval: [],
      issuedSubject: '',
    });
  });

  it('leaves the optional fields out when they are not set', async () => {
    const { env, created } = makeEnv();
    await createRefreshTokenFamily(env, { ...input, resourceAudience: '' });
    for (const key of [
      'resourceAudience',
      'authContext',
      'consentGeneration',
      'releaseApproval',
      'issuedSubject',
    ]) {
      expect(created[0]).not.toHaveProperty(key);
    }
  });

  it('gives each family its own jti', async () => {
    const { env } = makeEnv();
    const a = await createRefreshTokenFamily(env, input);
    const b = await createRefreshTokenFamily(env, input);
    expect(a.jti).not.toBe(b.jti);
  });
});

describe('revokeUserRefreshTokenFamilies', () => {
  const run = (env: Env, over: Record<string, unknown> = {}) =>
    revokeUserRefreshTokenFamilies(env, adapter, {
      tenantId: 't1',
      userId: 'u1',
      reason: 'password changed',
      ...over,
    });

  it('revokes each distinct rotator instance once, by user, and marks the listed rows', async () => {
    seed([
      { jti: 'v1_0_a', client_id: 'c1' },
      { jti: 'v1_0_b', client_id: 'c1' }, // same instance as the first: revoked once
      { jti: 'v1_1_c', client_id: 'c1' },
      { jti: 'rt_legacy', client_id: 'c2' },
    ]);
    const { env, revoked } = makeEnv();
    const result = await run(env);
    expect(result).toEqual({ familyCount: 4, instanceCount: 3 });
    expect(revoked.map((r) => r.instance).sort()).toEqual([
      'tenant:t1:refresh-rotator:c1:v1:shard-0',
      'tenant:t1:refresh-rotator:c1:v1:shard-1',
      'tenant:t1:refresh-rotator:c2',
    ]);
    expect(revoked.every((r) => r.userId === 'u1' && r.reason === 'password changed')).toBe(true);
    expect(Object.values(revokedFlags())).toEqual([1, 1, 1, 1]);
  });

  it('skips families already marked revoked, whatever their expiry, and other users and tenants', async () => {
    seed([
      { jti: 'v1_0_live', expires_at: 0 }, // expired in the index but never revoked: still revoked
      { jti: 'v1_1_done', is_revoked: 1 },
      { jti: 'v1_2_other-user', user_id: 'u2' },
      { jti: 'v1_3_other-tenant', tenant_id: 't2' },
    ]);
    const { env, revoked } = makeEnv();
    expect(await run(env)).toEqual({ familyCount: 1, instanceCount: 1 });
    expect(revoked.map((r) => r.instance)).toEqual(['tenant:t1:refresh-rotator:c1:v1:shard-0']);
    expect(revokedFlags()).toEqual({
      v1_0_live: 1,
      v1_1_done: 1,
      'v1_2_other-user': 0,
      'v1_3_other-tenant': 0,
    });
  });

  it('has marked the rows by the time it resolves', async () => {
    seed([{ jti: 'v1_0_a' }]);
    const delayed = {
      ...adapter,
      execute: async (sql: string, params?: unknown[]) => {
        await new Promise((resolve) => setTimeout(resolve, 20));
        return adapter.execute(sql, params);
      },
    };
    const { env } = makeEnv();
    await revokeUserRefreshTokenFamilies(env, delayed, {
      tenantId: 't1',
      userId: 'u1',
      reason: 'r',
    });
    expect(revokedFlags()).toEqual({ v1_0_a: 1 });
  });

  it('narrows to one client', async () => {
    seed([
      { jti: 'v1_0_a', client_id: 'c1' },
      { jti: 'v1_0_b', client_id: 'c2' },
    ]);
    const { env, revoked } = makeEnv();
    expect(await run(env, { clientId: 'c2' })).toEqual({ familyCount: 1, instanceCount: 1 });
    expect(revoked.map((r) => r.instance)).toEqual(['tenant:t1:refresh-rotator:c2:v1:shard-0']);
    expect(revokedFlags()).toEqual({ v1_0_a: 0, v1_0_b: 1 });
  });

  it('reports zero and touches nothing when there is no family', async () => {
    const { env, revoked } = makeEnv();
    expect(await run(env)).toEqual({ familyCount: 0, instanceCount: 0 });
    expect(revoked).toEqual([]);
  });

  it('fails before marking anything when a revocation fails, so a retry can finish', async () => {
    seed([
      { jti: 'v1_0_a', client_id: 'c1' },
      { jti: 'v1_1_b', client_id: 'c1' },
    ]);
    const { env, revoked, failOn } = makeEnv();
    failOn.add('tenant:t1:refresh-rotator:c1:v1:shard-1');
    await expect(run(env)).rejects.toThrow('revoke failed');
    expect(revokedFlags()).toEqual({ v1_0_a: 0, v1_1_b: 0 });
    expect(revoked).toHaveLength(1);
    failOn.clear();
    expect(await run(env)).toEqual({ familyCount: 2, instanceCount: 2 });
    expect(revokedFlags()).toEqual({ v1_0_a: 1, v1_1_b: 1 });
  });

  it('requires a tenant id when resolving a family', async () => {
    seed([{ jti: 'v1_0_a', tenant_id: '  ' }]);
    const { env } = makeEnv();
    await expect(run(env, { tenantId: '  ' })).rejects.toThrow(
      'Refresh token rotator lookup requires tenantId'
    );
  });
});
