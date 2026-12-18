/**
 * The refresh_token grant on a runtime with ports (no rotator binding): the family is read,
 * rotated and revoked through the refresh family port, a replayed token ends its family, a token
 * of a replaced family revokes nothing, an unavailable store answers 503 before anything is spent,
 * the family's session reaches the refreshed ID token and the session-client store, and the grant
 * bound of every kind of family is admitted as on Cloudflare (src/token.ts handleRefreshTokenGrant).
 * The same grant without ports still reaches the rotator the way it always did.
 */
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { mocks, resetHarness, callToken } from './helpers/mut-grants-harness';
import {
  presentRefreshToken,
  refresh,
  refreshClient,
  RT_CLIENT_ID,
  RT_JTI,
  RT_SCOPE,
  RT_SECRET,
} from './helpers/mut-grants-refresh-fixture';
import { createTestRefreshTokenJWT } from './helpers/fixtures';
import type { MockEnv } from './helpers/mocks';
import { tokenHandler } from '../token';

const actual = await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');

const USER = 'user-001';
const FIRST = 'v1_0_rt_first';
const DAY_MS = 86_400_000;

type Family = Record<string, unknown> & {
  version: number;
  last_jti: string;
  first_jti?: string;
  expires_at: number;
};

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

/**
 * The port's families in memory, with the rotator's answers: one family per user for the client;
 * a rotation refuses a token of a replaced family without revoking, and revokes on a replay.
 */
function familyStore() {
  const families = new Map<string, Family>();
  let rotations = 0;
  const failures: Partial<Record<string, Error>> = {};
  const fail = (name: string) => {
    const error = failures[name];
    if (error) throw error;
  };
  const rpc = {
    validateRpc: vi.fn(async (userId: string, version: number, clientId: string, jti?: string) => {
      fail('validateRpc');
      const family = families.get(userId);
      if (
        !family ||
        family.expires_at <= Date.now() ||
        family.version !== version ||
        family.client_id !== clientId ||
        (jti !== undefined && family.last_jti !== jti)
      ) {
        return { valid: false };
      }
      return { valid: true, family: { ...family } };
    }),
    rotateRpc: vi.fn(async (request: Record<string, unknown>) => {
      fail('rotateRpc');
      const userId = request.userId as string;
      const family = families.get(userId);
      if (!family) throw new Error('invalid_grant: Token family not found');
      if (request.familyJti !== undefined && request.familyJti !== family.first_jti) {
        throw new Error('invalid_grant: Token family replaced');
      }
      if ((request.incomingVersion as number) < family.version) {
        families.delete(userId);
        throw new Error('invalid_grant: Token theft detected. Family revoked.');
      }
      if (request.incomingJti !== family.last_jti) {
        families.delete(userId);
        throw new Error('invalid_grant: Token theft detected (JTI mismatch). Family revoked.');
      }
      rotations += 1;
      const next: Family = {
        ...family,
        version: family.version + 1,
        last_jti: `v1_0_rt_rotated_${rotations}`,
      };
      families.set(userId, next);
      return {
        newVersion: next.version,
        newJti: next.last_jti,
        expiresIn: 7200,
        expiresAt: next.expires_at,
        ...(next.first_jti ? { familyJti: next.first_jti } : {}),
        allowedScope: next.allowed_scope as string,
      };
    }),
    revokeFamilyIfFirstJtiRpc: vi.fn(async (userId: string, firstJti: string) => {
      fail('revokeFamilyIfFirstJtiRpc');
      const family = families.get(userId);
      if (!family || family.first_jti !== firstJti) return false;
      families.delete(userId);
      return true;
    }),
    revokeFamilyIfCurrentRpc: vi.fn(async (userId: string, lastJti: string, version: number) => {
      const family = families.get(userId);
      if (!family) return { v: 1, outcome: 'absent' };
      if (family.last_jti !== lastJti || family.version !== version) {
        return { v: 1, outcome: 'not_current' };
      }
      families.delete(userId);
      return { v: 1, outcome: 'revoked' };
    }),
    clampLegacyFamilyBoundRpc: vi.fn(
      async (request: { userId: string; lastJti: string; version: number; boundMs: number }) => {
        const family = families.get(request.userId);
        if (!family || family.last_jti !== request.lastJti || family.version !== request.version) {
          return { v: 1, outcome: 'not_current' };
        }
        const ms = Math.min(family.created_at as number, request.boundMs);
        families.set(request.userId, {
          ...family,
          revocation_bound_at_ms: ms,
          bound_source: 'legacy_clamped',
        });
        return { v: 1, outcome: 'clamped', bound: { kind: 'bound', ms, source: 'legacy_clamped' } };
      }
    ),
  };
  const port = {
    forFamily: vi.fn(() => strict('family', rpc)),
    revokeUserFamilies: vi.fn(),
    pruneExpired: vi.fn(),
  };
  return {
    families,
    rpc,
    port: strict('refreshTokens', port),
    forFamily: port.forFamily,
    failures,
  };
}

function storedFamily(overrides: Record<string, unknown> = {}): Family {
  const now = Date.now();
  return {
    tenant_id: 'default',
    version: 1,
    last_jti: FIRST,
    last_used_at: now,
    expires_at: now + DAY_MS,
    created_at: now - 1_000,
    first_jti: FIRST,
    user_id: USER,
    client_id: RT_CLIENT_ID,
    allowed_scope: RT_SCOPE,
    release_approval: ['*'],
    revocation_bound_at_ms: 5_000,
    bound_source: 'supplied',
    session_id: 'session-1',
    sid: 'sid-1',
    ...overrides,
  };
}

let env: MockEnv;
let store: ReturnType<typeof familyStore>;
let sessionClients: { register: Mock; list: Mock; resolveOidcSid: Mock; purgeEndedSessions: Mock };
let tokenRevocation: { revoke: Mock; isRevoked: Mock };

/** A runtime with ports whose refresh store holds `family` for the user. */
function portRuntime(family: Family | null = storedFamily()) {
  store = familyStore();
  if (family) store.families.set(USER, family);
  sessionClients = {
    register: vi.fn(async (input: { tenantId: string; sessionId: string; clientId: string }) => ({
      id: 'record-1',
      tenant_id: input.tenantId,
      session_id: input.sessionId,
      client_id: input.clientId,
      first_token_at: 1,
      last_token_at: 1,
      last_seen_at: null,
    })),
    list: vi.fn(),
    resolveOidcSid: vi.fn(),
    purgeEndedSessions: vi.fn(),
  };
  tokenRevocation = {
    revoke: vi.fn(async () => ({ expiresAtMs: Date.now() + DAY_MS })),
    isRevoked: vi.fn().mockResolvedValue(false),
  };
  const ports = env as unknown as Record<string, unknown>;
  ports.AUTH_RUNTIME_PORTS = {
    sessions: {},
    sessionClients,
    tokenRevocation,
    refreshTokens: store.port,
  };
  // Undefined rather than deleted: the mock context fills in any binding the env lacks.
  ports.REFRESH_TOKEN_ROTATOR = undefined;
}

/** Presents a refresh token whose (verified) claims are `claims`. */
async function present(claims: { jti: string; rtv?: number; fid?: string }) {
  const now = Math.floor(Date.now() / 1000);
  mocks.parseToken.mockReturnValue({
    iss: 'https://auth.example.com',
    sub: USER,
    aud: RT_CLIENT_ID,
    client_id: RT_CLIENT_ID,
    scope: RT_SCOPE,
    iat: now,
    exp: now + 86_400,
    ...claims,
  });
  const sent = createTestRefreshTokenJWT();
  const result = await callToken(tokenHandler, env, {
    grant_type: 'refresh_token',
    refresh_token: sent,
    client_id: RT_CLIENT_ID,
    client_secret: RT_SECRET,
  });
  return { ...result, sent };
}

const current = () => store.families.get(USER);
const presentCurrent = () => {
  const family = current() as Family;
  return present({ jti: family.last_jti, rtv: family.version, fid: family.first_jti });
};

function accessOptions(): Record<string, unknown> {
  const call = (mocks.createAccessToken.mock.calls.at(-1) ?? []) as unknown[];
  return call[5] as Record<string, unknown>;
}

function accessRevoked(): boolean {
  return tokenRevocation.revoke.mock.calls.some(
    ([input]) => (input as { jti: string }).jti === 'at-jti-001'
  );
}

beforeEach(() => {
  env = resetHarness();
  mocks.getClientCached.mockResolvedValue(refreshClient());
  mocks.getRefreshToken.mockImplementation(actual.getRefreshToken as never);
  portRuntime();
});

describe('the refresh grant on a runtime with ports', () => {
  it('rotates through the port and signs the family into the new token', async () => {
    const result = await presentCurrent();
    expect(result.status).toBe(200);
    expect(result.body.refresh_token).toBe('mock-refresh-token');
    expect(store.forFamily).toHaveBeenCalledWith({
      tenantId: 'default',
      clientId: RT_CLIENT_ID,
      jti: FIRST,
    });
    expect(store.rpc.rotateRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        incomingVersion: 1,
        incomingJti: FIRST,
        userId: USER,
        clientId: RT_CLIENT_ID,
        tenantId: 'default',
        familyJti: FIRST,
      })
    );
    const [claims, , , expiresIn, jti, version] = mocks.createRefreshToken.mock.calls[0];
    expect(claims.fid).toBe(FIRST);
    expect([expiresIn, jti, version]).toEqual([7200, 'v1_0_rt_rotated_1', 2]);
    expect(current()).toMatchObject({ version: 2, last_jti: 'v1_0_rt_rotated_1' });
    // The port holds the user's families: no relational index is written.
    await Promise.all(
      vi.mocked(result.ctx.executionCtx.waitUntil).mock.calls.map(([work]) => work)
    );
    expect(mocks.recordRefreshTokenFamilyIndex).not.toHaveBeenCalled();
    expect(mocks.updateRefreshTokenFamilyIndexExpiry).not.toHaveBeenCalled();
  });

  it('carries the family sid in the refreshed ID token and records the client for its session first', async () => {
    const result = await presentCurrent();
    expect(result.status).toBe(200);
    expect(mocks.createIDToken.mock.calls[0][0]).toMatchObject({ sid: 'sid-1', sub: USER });
    expect(sessionClients.register).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'default',
        sessionId: 'session-1',
        clientId: RT_CLIENT_ID,
        oidcSid: 'sid-1',
        oidcSub: USER,
      })
    );
    expect(sessionClients.register.mock.invocationCallOrder[0]).toBeLessThan(
      store.rpc.rotateRpc.mock.invocationCallOrder[0]
    );
  });

  it('records no session client for a family granted without a session', async () => {
    portRuntime(storedFamily({ session_id: undefined, sid: undefined }));
    const result = await presentCurrent();
    expect(result.status).toBe(200);
    expect(mocks.createIDToken.mock.calls[0][0]).not.toHaveProperty('sid');
    expect(sessionClients.register).not.toHaveBeenCalled();
  });

  it('answers 503 and keeps the family when the session client cannot be recorded', async () => {
    sessionClients.register.mockRejectedValue(new Error('state database down'));
    const result = await presentCurrent();
    expect(result.status).toBe(503);
    expect(result.body.error).toBe('temporarily_unavailable');
    expect(result.body).not.toHaveProperty('refresh_token');
    expect(store.rpc.rotateRpc).not.toHaveBeenCalled();
    expect(accessRevoked()).toBe(true);
    // The same token works on a retry.
    sessionClients.register.mockResolvedValue({});
    expect((await presentCurrent()).status).toBe(200);
  });

  it('ends the family when an older token of it is replayed, and refuses its current token too', async () => {
    expect((await presentCurrent()).status).toBe(200);
    const replay = await present({ jti: FIRST, rtv: 1, fid: FIRST });
    expect(replay.status).toBe(400);
    expect(replay.body.error).toBe('invalid_grant');
    expect(store.rpc.revokeFamilyIfFirstJtiRpc).toHaveBeenCalledWith(
      USER,
      FIRST,
      'refresh_token_replay'
    );
    expect(current()).toBeUndefined();
    const after = await present({ jti: 'v1_0_rt_rotated_1', rtv: 2, fid: FIRST });
    expect(after.status).toBe(400);
    expect(after.body.error).toBe('invalid_grant');
    // Nothing was minted for either refused token.
    expect(mocks.createAccessToken).toHaveBeenCalledTimes(1);
  });

  it('refuses a token of a family a newer grant replaced without touching the new family', async () => {
    portRuntime(storedFamily({ first_jti: 'v1_0_rt_new', last_jti: 'v1_0_rt_new' }));
    const result = await present({ jti: FIRST, rtv: 1, fid: FIRST });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_grant');
    expect(current()).toMatchObject({ first_jti: 'v1_0_rt_new', version: 1 });
    expect(store.rpc.rotateRpc).not.toHaveBeenCalled();
  });

  it('refuses a token of a replaced family that reaches the rotation, revoking nothing', async () => {
    // A family made again with the same first JWT ID cannot exist; a validate the store answered
    // before the replacement can: the rotation is then the one that tells.
    store.rpc.validateRpc.mockResolvedValueOnce({
      valid: true,
      family: storedFamily({ first_jti: FIRST }),
    });
    store.families.set(USER, storedFamily({ first_jti: 'v1_0_rt_new', last_jti: FIRST }));
    const result = await present({ jti: FIRST, rtv: 1, fid: FIRST });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_grant');
    expect(current()).toMatchObject({ first_jti: 'v1_0_rt_new' });
    expect(accessRevoked()).toBe(true);
  });

  it('ends the family when a concurrent rotation finds the token already used', async () => {
    store.rpc.validateRpc.mockResolvedValueOnce({ valid: true, family: storedFamily() });
    store.families.set(USER, storedFamily({ version: 2, last_jti: 'v1_0_rt_other' }));
    const result = await present({ jti: FIRST, rtv: 1, fid: FIRST });
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: 'invalid_grant',
      error_description: 'Refresh token has been revoked',
    });
    expect(current()).toBeUndefined();
    expect(accessRevoked()).toBe(true);
  });

  it.each(['validateRpc', 'rotateRpc', 'revokeFamilyIfFirstJtiRpc'])(
    'answers 503 with no token when the store cannot answer %s',
    async (operation) => {
      store.failures[operation] = new actual.RuntimePortUnavailableError('refresh_family_store');
      const before = current();
      const result =
        operation === 'revokeFamilyIfFirstJtiRpc'
          ? await present({ jti: 'v1_0_rt_stale', rtv: 1, fid: FIRST })
          : await presentCurrent();
      expect(result.status).toBe(503);
      expect(result.body.error).toBe('temporarily_unavailable');
      expect(result.body).not.toHaveProperty('refresh_token');
      expect(result.body).not.toHaveProperty('access_token');
      expect(mocks.createRefreshToken).not.toHaveBeenCalled();
      expect(current()).toEqual(before);
      if (operation === 'rotateRpc') expect(accessRevoked()).toBe(true);
      else expect(mocks.createAccessToken).not.toHaveBeenCalled();
    }
  );

  it('answers a lifetime the store cannot keep as a non-retryable server error', async () => {
    store.failures.rotateRpc = new Error('refresh_family_lifetime_out_of_range');
    const result = await presentCurrent();
    expect(result.status).toBe(500);
    expect(result.body.error).toBe('server_error');
    expect(result.body).not.toHaveProperty('refresh_token');
    expect(accessRevoked()).toBe(true);
    expect(current()).toMatchObject({ version: 1 });
  });

  it('answers a rotation the store may have applied without confirming it as a server error, not 503', async () => {
    store.failures.rotateRpc = new actual.RefreshFamilyOutcomeUnknownError();
    const result = await presentCurrent();
    expect(result.status).toBe(500);
    expect(result.body.error).toBe('server_error');
    // Nothing in the answer invites presenting the same token again.
    expect(String(result.body.error_description)).not.toMatch(/again|retry|temporar/iu);
    expect(result.body).not.toHaveProperty('refresh_token');
    expect(result.body).not.toHaveProperty('access_token');
    expect(mocks.createRefreshToken).not.toHaveBeenCalled();
    expect(accessRevoked()).toBe(true);
  });

  it('answers a rotation the store refused for another reason as invalid_grant, not 503', async () => {
    store.failures.rotateRpc = new Error('invalid_scope: Requested scope is not allowed');
    const result = await presentCurrent();
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_grant');
  });

  it('revokes the minted access token and the family when the recheck refuses', async () => {
    mocks.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    const result = await presentCurrent();
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_grant');
    expect(accessRevoked()).toBe(true);
    expect(store.rpc.revokeFamilyIfCurrentRpc).toHaveBeenCalledWith(
      USER,
      FIRST,
      1,
      'grant_revoked'
    );
    expect(current()).toBeUndefined();
    expect(store.rpc.rotateRpc).not.toHaveBeenCalled();
  });

  it('returns the same token without rotating when rotation is off', async () => {
    mocks.settings.oauth = { ...mocks.settings.oauth, 'oauth.refresh_token_rotation': false };
    const result = await presentCurrent();
    expect(result.status).toBe(200);
    expect(result.body.refresh_token).toBe(result.sent);
    expect(store.rpc.rotateRpc).not.toHaveBeenCalled();
    expect(current()).toMatchObject({ version: 1, last_jti: FIRST });
  });

  it('answers a malformed token as invalid_grant without reading the store', async () => {
    mocks.parseToken.mockImplementation(() => {
      throw new Error('not a JWT');
    });
    const result = await callToken(tokenHandler, env, {
      grant_type: 'refresh_token',
      refresh_token: 'not-a-jwt',
      client_id: RT_CLIENT_ID,
      client_secret: RT_SECRET,
    });
    expect(result.status).toBe(400);
    expect(result.body.error).toBe('invalid_grant');
    expect(store.forFamily).not.toHaveBeenCalled();
  });
});

/**
 * Every kind of stored family bound, with and without a revocation epoch, on a family never
 * rotated and on one rotated before: what is admitted, what the access token is minted with, and
 * which families end. The epoch is 10 000 ms; supplied bounds are 5 000 ms (before it).
 */
describe('family bound admission on a runtime with ports', () => {
  const EPOCH = 10_000;
  type Expected = { status: 200; boundMs: number } | { status: 400; revoked: boolean };
  const fixtures: Array<{
    name: string;
    fields: Record<string, unknown>;
    noEpoch: Expected;
    epoch: Expected;
  }> = [
    {
      name: 'supplied',
      fields: {},
      noEpoch: { status: 200, boundMs: 5_000 },
      epoch: { status: 400, revoked: true },
    },
    {
      name: 'store_assigned',
      fields: { bound_source: 'store_assigned' },
      noEpoch: { status: 200, boundMs: 5_000 },
      epoch: { status: 400, revoked: true },
    },
    {
      name: 'legacy_clamped',
      fields: { bound_source: 'legacy_clamped' },
      noEpoch: { status: 200, boundMs: 5_000 },
      epoch: { status: 400, revoked: true },
    },
    {
      name: 'store_unbounded (Tier 2 at each refresh)',
      fields: { bound_source: 'store_unbounded', revocation_bound_at_ms: undefined },
      noEpoch: { status: 200, boundMs: 1 },
      epoch: { status: 200, boundMs: EPOCH + 1 },
    },
    {
      name: 'pre-A0 with created_at (clamped at its first admission)',
      fields: { bound_source: undefined, revocation_bound_at_ms: undefined, created_at: 1_000 },
      noEpoch: { status: 200, boundMs: 1 },
      epoch: { status: 400, revoked: true },
    },
    {
      name: 'D13 (no created_at: the floor)',
      fields: { bound_source: undefined, revocation_bound_at_ms: undefined, created_at: undefined },
      noEpoch: { status: 200, boundMs: 1 },
      epoch: { status: 400, revoked: true },
    },
    {
      name: 'malformed',
      fields: { bound_source: 'supplied', revocation_bound_at_ms: undefined },
      noEpoch: { status: 400, revoked: true },
      epoch: { status: 400, revoked: true },
    },
  ];
  const cases = fixtures.flatMap((fixture) =>
    [null, EPOCH].flatMap((epoch) => [1, 3].map((version) => ({ fixture, epoch, version })))
  );

  it.each(cases)(
    '$fixture.name, epoch $epoch, version $version',
    async ({ fixture, epoch, version }) => {
      const lastJti = version === 1 ? FIRST : 'v1_0_rt_v3';
      const fields = Object.fromEntries(
        Object.entries({ version, last_jti: lastJti, ...fixture.fields }).filter(
          ([, value]) => value !== undefined
        )
      );
      const family = storedFamily(fields);
      for (const [key, value] of Object.entries(fixture.fields)) {
        if (value === undefined) delete family[key];
      }
      portRuntime(family);
      mocks.admitGrant.mockImplementation(async (_env: unknown, input: { boundAtMs: unknown }) =>
        epoch === null
          ? { outcome: 'allow', revokedAfterMs: null }
          : input.boundAtMs === 'none' || (input.boundAtMs as number) <= epoch
            ? { outcome: 'deny', reason: 'grant_revoked' }
            : { outcome: 'allow', revokedAfterMs: epoch }
      );
      mocks.tier2BoundMs.mockResolvedValue({ kind: 'bound', ms: (epoch ?? 0) + 1 });
      const expected = epoch === null ? fixture.noEpoch : fixture.epoch;

      const result = await present({ jti: lastJti, rtv: version, fid: FIRST });

      expect(result.status).toBe(expected.status);
      if (expected.status === 200) {
        expect(accessOptions()).toMatchObject({ grantBoundMs: expected.boundMs });
        expect(current()).toMatchObject({ version: version + 1 });
        expect(mocks.createRefreshToken.mock.calls[0][0].fid).toBe(FIRST);
      } else {
        expect(result.body.error).toBe('invalid_grant');
        expect(mocks.createAccessToken).not.toHaveBeenCalled();
        expect(current() === undefined).toBe(expected.revoked);
      }
    }
  );
});

describe('the refresh grant without ports (Cloudflare)', () => {
  beforeEach(() => {
    env = resetHarness();
  });

  it('reaches the rotator the JWT ID routes to with the request it always sent', async () => {
    const presented = presentRefreshToken(env, {
      payload: { rtv: 1, fid: 'rt-first' },
      family: { family_first_jti: 'rt-first', family_sid: 'sid-1', family_session_id: 's-1' },
      rotation: { familyJti: 'rt-first', expiresAt: Date.now() + DAY_MS },
    });
    const result = await refresh(env, presented);
    expect(result.status).toBe(200);
    expect(env.REFRESH_TOKEN_ROTATOR.idFromName).toHaveBeenCalledWith(
      actual.buildRefreshTokenRotatorInstanceName(RT_CLIENT_ID, 0, null, 'default')
    );
    // No familyJti: the rotator keeps its own rule.
    expect(presented.rotateRpc).toHaveBeenCalledWith({
      incomingVersion: 1,
      incomingJti: RT_JTI,
      userId: USER,
      clientId: RT_CLIENT_ID,
      tenantId: 'default',
      requestedScope: undefined,
      lifetime: expect.objectContaining({ ttl: 86400 * 30 }) as unknown,
    });
    // Additive: the new token names its family, the refreshed ID token the family's sid.
    expect(mocks.createRefreshToken.mock.calls[0][0].fid).toBe('rt-first');
    expect(mocks.createIDToken.mock.calls[0][0]).toMatchObject({ sid: 'sid-1' });
    // The relational index is still kept current.
    await Promise.all(
      vi.mocked(result.ctx.executionCtx.waitUntil).mock.calls.map(([work]) => work)
    );
    expect(mocks.updateRefreshTokenFamilyIndexExpiry).toHaveBeenCalledTimes(1);
  });

  it('keeps answering a rotator failure as invalid_grant', async () => {
    const presented = presentRefreshToken(env, { rotation: new Error('storage down') });
    const result = await refresh(env, presented);
    expect(result.status).toBe(400);
    expect(result.body).toMatchObject({
      error: 'invalid_grant',
      error_description: 'Token rotation failed',
    });
  });

  it('does not revoke on a token that is not the latest (the rotator decides at rotation)', async () => {
    const revokeFamilyIfFirstJtiRpc = vi.fn();
    presentRefreshToken(env, { payload: { fid: 'rt-first' } });
    mocks.getRefreshToken.mockResolvedValue(null);
    env.REFRESH_TOKEN_ROTATOR.get = vi.fn().mockReturnValue({ revokeFamilyIfFirstJtiRpc });
    const result = await refresh(env, {
      token: createTestRefreshTokenJWT(),
      payload: {},
      rotateRpc: vi.fn(),
    });
    expect(result.status).toBe(400);
    expect(revokeFamilyIfFirstJtiRpc).not.toHaveBeenCalled();
  });
});
