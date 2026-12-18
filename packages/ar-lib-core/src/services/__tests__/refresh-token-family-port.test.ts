/**
 * The refresh helpers on a runtime with a refresh family port (no rotator binding): every call goes
 * to the port, by tenant, client and JWT ID, and nothing reads shard configuration, the rotator
 * binding or the relational family index. The same helpers without the port still reach the
 * rotator instance the JWT ID routes to, with the requests they always sent.
 */
import { beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import type { Env } from '../../types/env';
import {
  createRefreshTokenFamily,
  getRefreshTokenRotatorStubByJti,
  refreshFamilyRpcByJti,
  revokeRefreshTokenFamilyIfCurrent,
  revokeUserRefreshTokenFamilies,
  settleFamilyObligation,
} from '../refresh-token-family-store';
import {
  deleteRefreshToken,
  getRefreshToken,
  storeRefreshToken,
} from '../../utils/refresh-token-store';
import { RuntimePortUnavailableError } from '../../utils/runtime-ports';
import { REFRESH_FAMILY_STORE_UNAVAILABLE } from '../../types/auth-runtime-ports';
import { buildRefreshTokenRotatorInstanceName } from '../../utils/refresh-token-sharding';

const TENANT = 'tenant_a';
const CLIENT = 'client_a';

/** An object that refuses any member it was not given (a call the code should not make). */
function strict<T extends object>(name: string, members: T): T {
  return new Proxy(members, {
    get(target, property) {
      if (typeof property === 'symbol' || property === 'then') return undefined;
      if (!(property in target)) throw new Error(`unexpected call: ${name}.${property}`);
      return (target as Record<string, unknown>)[property];
    },
  });
}

type FamilyMembers = Record<string, Mock>;

interface FakePort {
  port: {
    forFamily: Mock;
    revokeUserFamilies: Mock;
    pruneExpired: Mock;
  };
  family: FamilyMembers;
}

function fakePort(family: FamilyMembers = {}, extra: Partial<FakePort['port']> = {}): FakePort {
  const familyRpc = strict('family', family);
  const port = {
    forFamily: vi.fn(() => familyRpc),
    revokeUserFamilies: vi.fn(),
    pruneExpired: vi.fn(),
    ...extra,
  };
  return { port, family };
}

/** A runtime with ports: the refresh port and nothing else the helpers could fall back to. */
function portEnv(fake: FakePort): Env {
  return strict('env', {
    AUTH_RUNTIME_PORTS: strict('ports', { refreshTokens: strict('refreshTokens', fake.port) }),
    REFRESH_TOKEN_ROTATOR: undefined,
  }) as unknown as Env;
}

const unavailable = () => new RuntimePortUnavailableError('refresh_family_store');

const LIVE_FAMILY = {
  tenant_id: TENANT,
  version: 3,
  last_jti: 'v1_0_rt_last',
  last_used_at: 1,
  expires_at: Date.now() + 60_000,
  created_at: 1_000,
  first_jti: 'v1_0_rt_first',
  user_id: 'user-1',
  client_id: CLIENT,
  allowed_scope: 'openid offline_access',
  revocation_bound_at_ms: 2_000,
  bound_source: 'supplied',
  session_id: 'session-1',
  sid: 'sid-1',
};

describe('refresh family helpers with a refresh port', () => {
  it('names the port family of a JWT ID by tenant, client and JWT ID', () => {
    const fake = fakePort();
    refreshFamilyRpcByJti(portEnv(fake), CLIENT, 'v1_0_rt_x', ` ${TENANT} `);
    expect(fake.port.forFamily).toHaveBeenCalledWith({
      tenantId: TENANT,
      clientId: CLIENT,
      jti: 'v1_0_rt_x',
    });
    expect(() => refreshFamilyRpcByJti(portEnv(fake), CLIENT, 'v1_0_rt_x', ' ')).toThrow(
      'requires tenantId'
    );
  });

  it('creates a family through the port with the session of the grant, reading no shard config', async () => {
    const created = { version: 1, newJti: 'x', expiresIn: 60, allowedScope: 'openid' };
    const fake = fakePort({ createFamilyRpc: vi.fn().mockResolvedValue(created) });
    const result = await createRefreshTokenFamily(portEnv(fake), {
      userId: 'user-1',
      clientId: CLIENT,
      scope: 'openid offline_access',
      ttl: 60,
      tenantId: TENANT,
      issuedSubject: 'pairwise-sub',
      bound: { kind: 'bound', ms: 2_000 },
      sessionId: 'session-1',
      sid: 'sid-1',
    });
    expect(result.jti).toMatch(/^v1_0_rt_[0-9a-f-]{36}$/u);
    expect(result.family).toBe(created);
    expect(result.resolution).toMatchObject({ generation: 1, shardIndex: 0, tenantId: TENANT });
    expect(fake.port.forFamily).toHaveBeenCalledWith({
      tenantId: TENANT,
      clientId: CLIENT,
      jti: result.jti,
    });
    expect(fake.family.createFamilyRpc).toHaveBeenCalledWith({
      jti: result.jti,
      userId: 'user-1',
      clientId: CLIENT,
      scope: 'openid offline_access',
      ttl: 60,
      tenantId: TENANT,
      issuedSubject: 'pairwise-sub',
      bound: { kind: 'bound', ms: 2_000 },
      sessionId: 'session-1',
      sid: 'sid-1',
    });
  });

  it('gives the port the lifetime model the family will be rotated under', async () => {
    const fake = fakePort({ createFamilyRpc: vi.fn().mockResolvedValue({ version: 1 }) });
    const lifetime = { ttl: 60, sliding: true, absoluteTtl: null };
    await createRefreshTokenFamily(portEnv(fake), {
      userId: 'user-1',
      clientId: CLIENT,
      scope: 'openid',
      ttl: 60,
      tenantId: TENANT,
      lifetime,
    });
    expect(fake.family.createFamilyRpc.mock.calls[0][0]).toMatchObject({ lifetime });
  });

  it('passes the store being unavailable through, never as a family', async () => {
    const fake = fakePort({ createFamilyRpc: vi.fn().mockRejectedValue(unavailable()) });
    await expect(
      createRefreshTokenFamily(portEnv(fake), {
        userId: 'user-1',
        clientId: CLIENT,
        scope: 'openid',
        ttl: 60,
        tenantId: TENANT,
      })
    ).rejects.toMatchObject({ code: REFRESH_FAMILY_STORE_UNAVAILABLE });
  });

  it('reads a presented token through validateRpc, with the session its family kept', async () => {
    const fake = fakePort({
      validateRpc: vi.fn().mockResolvedValue({ valid: true, family: LIVE_FAMILY }),
    });
    const data = await getRefreshToken(portEnv(fake), 'user-1', 3, CLIENT, 'v1_0_rt_last', TENANT);
    expect(fake.family.validateRpc).toHaveBeenCalledWith('user-1', 3, CLIENT, 'v1_0_rt_last');
    expect(data).toMatchObject({
      jti: 'v1_0_rt_last',
      sub: 'user-1',
      client_id: CLIENT,
      scope: 'openid offline_access',
      family_first_jti: 'v1_0_rt_first',
      family_version: 3,
      family_bound_source: 'supplied',
      family_revocation_bound_at_ms: 2_000,
      family_session_id: 'session-1',
      family_sid: 'sid-1',
    });
  });

  it('answers null for a token that is not the latest of a live family', async () => {
    const fake = fakePort({ validateRpc: vi.fn().mockResolvedValue({ valid: false }) });
    expect(
      await getRefreshToken(portEnv(fake), 'user-1', 1, CLIENT, 'v1_0_rt_old', TENANT)
    ).toBeNull();
  });

  it('rejects when the port cannot read the family (not "no such token")', async () => {
    const fake = fakePort({ validateRpc: vi.fn().mockRejectedValue(unavailable()) });
    await expect(
      getRefreshToken(portEnv(fake), 'user-1', 1, CLIENT, 'v1_0_rt_x', TENANT)
    ).rejects.toBeInstanceOf(RuntimePortUnavailableError);
  });

  it('revokes a presented token by its family when the caller names it', async () => {
    const fake = fakePort({ revokeByJtiRpc: vi.fn().mockResolvedValue(true) });
    await deleteRefreshToken(portEnv(fake), 'v1_0_rt_old', CLIENT, TENANT, 'v1_0_rt_first');
    expect(fake.family.revokeByJtiRpc).toHaveBeenCalledWith(
      'v1_0_rt_old',
      'Token revocation requested',
      'v1_0_rt_first'
    );
    fake.family.revokeByJtiRpc.mockClear();
    await deleteRefreshToken(portEnv(fake), 'v1_0_rt_last', CLIENT, TENANT);
    expect(fake.family.revokeByJtiRpc).toHaveBeenCalledWith(
      'v1_0_rt_last',
      'Token revocation requested'
    );
  });

  it('lets a revocation the port could not make fail', async () => {
    const fake = fakePort({ revokeByJtiRpc: vi.fn().mockRejectedValue(unavailable()) });
    await expect(deleteRefreshToken(portEnv(fake), 'v1_0_rt_x', CLIENT, TENANT)).rejects.toThrow(
      RuntimePortUnavailableError
    );
  });

  it('records a family stored by its first JWT ID through the port', async () => {
    const fake = fakePort({ createFamilyRpc: vi.fn().mockResolvedValue({}) });
    // No settings store: the lifetime falls back to its default.
    const env = { AUTH_RUNTIME_PORTS: { refreshTokens: fake.port } } as unknown as Env;
    await storeRefreshToken(
      env,
      'v1_0_rt_first',
      { jti: 'v1_0_rt_first', client_id: CLIENT, sub: 'user-1', scope: 'openid', iat: 1, exp: 2 },
      TENANT
    );
    expect(fake.family.createFamilyRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        jti: 'v1_0_rt_first',
        userId: 'user-1',
        clientId: CLIENT,
        tenantId: TENANT,
      })
    );
    expect(fake.family.createFamilyRpc.mock.calls[0][0]).not.toHaveProperty('generation');
  });

  it('revokes every family of the user through the port, never reading the family index', async () => {
    const fake = fakePort({}, { revokeUserFamilies: vi.fn().mockResolvedValue({ revoked: 2 }) });
    const db = strict('db', {});
    const result = await revokeUserRefreshTokenFamilies(portEnv(fake), db as never, {
      tenantId: TENANT,
      userId: 'user-1',
      clientId: null,
      reason: 'consent_revoked',
    });
    expect(result).toEqual({ familyCount: 2, instanceCount: 2 });
    expect(fake.port.revokeUserFamilies).toHaveBeenCalledWith({
      tenantId: TENANT,
      userId: 'user-1',
      reason: 'consent_revoked',
    });
    await revokeUserRefreshTokenFamilies(portEnv(fake), db as never, {
      tenantId: TENANT,
      userId: 'user-1',
      clientId: CLIENT,
      reason: 'consent_revoked',
    });
    expect(fake.port.revokeUserFamilies).toHaveBeenLastCalledWith({
      tenantId: TENANT,
      userId: 'user-1',
      clientId: CLIENT,
      reason: 'consent_revoked',
    });
  });

  it('settles a family obligation through the port; an unavailable store stays pending', async () => {
    const settle = vi.fn().mockResolvedValue({ v: 1, outcome: 'revoked', owner: 'user-1' });
    const fake = fakePort({ settleFamilyObligationRpc: settle });
    const input = { tenantId: TENANT, clientId: CLIENT, firstJti: 'v1_0_rt_first' };
    expect(await settleFamilyObligation(portEnv(fake), input)).toEqual({
      kind: 'proven',
      outcome: 'revoked',
      owner: 'user-1',
    });
    settle.mockRejectedValueOnce(unavailable());
    expect(await settleFamilyObligation(portEnv(fake), input)).toEqual({
      kind: 'pending',
      reason: 'failure',
    });
  });

  it('never falls back to a by-user revocation on the port', async () => {
    const fake = fakePort({ revokeFamilyIfCurrentRpc: vi.fn().mockResolvedValue({}) });
    const input = {
      tenantId: TENANT,
      clientId: CLIENT,
      userId: 'user-1',
      lastJti: 'v1_0_rt_last',
      version: 3,
      reason: 'grant_revoked',
    };
    await expect(revokeRefreshTokenFamilyIfCurrent(portEnv(fake), input)).rejects.toThrow(
      'refresh_token_family_revocation_invalid_response'
    );
    fake.family.revokeFamilyIfCurrentRpc.mockResolvedValue({ v: 1, outcome: 'not_current' });
    expect(await revokeRefreshTokenFamilyIfCurrent(portEnv(fake), input)).toBe('not_current');
    fake.family.revokeFamilyIfCurrentRpc.mockRejectedValue(
      new Error('The RPC receiver does not implement the method "revokeFamilyIfCurrentRpc".')
    );
    await expect(revokeRefreshTokenFamilyIfCurrent(portEnv(fake), input)).rejects.toThrow();
  });
});

describe('refresh family helpers on Cloudflare (rotator binding, no ports)', () => {
  let env: Env;
  let stub: Record<string, Mock>;

  beforeEach(() => {
    stub = {
      createFamilyRpc: vi.fn().mockResolvedValue({ version: 1 }),
      validateRpc: vi.fn().mockResolvedValue({ valid: true, family: LIVE_FAMILY }),
      revokeByJtiRpc: vi.fn().mockResolvedValue(true),
    };
    env = {
      REFRESH_TOKEN_ROTATOR: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => stub),
      },
    } as unknown as Env;
  });

  it('reaches the rotator instance the JWT ID routes to, as the rotator lookup does', () => {
    const rpc = refreshFamilyRpcByJti(env, CLIENT, 'v2_3_rt_x', TENANT);
    expect(rpc).toBe(getRefreshTokenRotatorStubByJti(env, CLIENT, 'v2_3_rt_x', TENANT).stub);
    expect(env.REFRESH_TOKEN_ROTATOR.idFromName).toHaveBeenCalledWith(
      buildRefreshTokenRotatorInstanceName(CLIENT, 2, 3, TENANT)
    );
  });

  it('records the session of the grant on the rotator family', async () => {
    const result = await createRefreshTokenFamily(env, {
      userId: 'user-1',
      clientId: CLIENT,
      scope: 'openid',
      ttl: 60,
      tenantId: TENANT,
      sessionId: 'session-1',
      sid: 'sid-1',
    });
    expect(stub.createFamilyRpc).toHaveBeenCalledWith({
      jti: result.jti,
      userId: 'user-1',
      clientId: CLIENT,
      scope: 'openid',
      ttl: 60,
      tenantId: TENANT,
      sessionId: 'session-1',
      sid: 'sid-1',
      generation: result.resolution.generation,
      shardIndex: result.resolution.shardIndex,
    });
  });

  it('keeps the lifetime model out of the rotator request', async () => {
    const result = await createRefreshTokenFamily(env, {
      userId: 'user-1',
      clientId: CLIENT,
      scope: 'openid',
      ttl: 60,
      tenantId: TENANT,
      lifetime: { ttl: 60, sliding: true, absoluteTtl: null },
    });
    expect(stub.createFamilyRpc).toHaveBeenCalledWith({
      jti: result.jti,
      userId: 'user-1',
      clientId: CLIENT,
      scope: 'openid',
      ttl: 60,
      tenantId: TENANT,
      generation: result.resolution.generation,
      shardIndex: result.resolution.shardIndex,
    });
    expect(stub.createFamilyRpc.mock.calls[0][0]).not.toHaveProperty('lifetime');
  });

  it('reads the family on the rotator and exposes its session', async () => {
    const data = await getRefreshToken(env, 'user-1', 3, CLIENT, 'v1_0_rt_last', TENANT);
    expect(stub.validateRpc).toHaveBeenCalledWith('user-1', 3, CLIENT, 'v1_0_rt_last');
    expect(data).toMatchObject({ family_session_id: 'session-1', family_sid: 'sid-1' });
  });

  it('revokes by the latest JWT ID only, whatever family is named', async () => {
    await deleteRefreshToken(env, 'v1_0_rt_old', CLIENT, TENANT, 'v1_0_rt_first');
    expect(stub.revokeByJtiRpc).toHaveBeenCalledWith('v1_0_rt_old', 'Token revocation requested');
  });
});
