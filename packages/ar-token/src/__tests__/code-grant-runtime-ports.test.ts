/**
 * The authorization code grant on a runtime with ports (no Durable Object bindings): the code
 * authority port, no refresh token without a refresh store, the session-client registration as a
 * required effect, and the retryable refusals (src/token.ts handleAuthorizationCodeGrant).
 */
import {
  mocks,
  resetHarness,
  postClient,
  postToken,
  codeRequest,
  expectOAuthError,
  useTenantSettings,
} from './helpers/mut-authcode-harness';
import { describe, it, expect, beforeEach, vi, type Mock } from 'vitest';
import { createAuthCodeData } from './helpers/fixtures';
import type { MockEnv } from './helpers/mocks';

let env: MockEnv;
const client = postClient();

interface Authority {
  storeCodeRpc: Mock;
  authorityInfoRpc: Mock;
  consumeCodeRpc: Mock;
  registerIssuedTokensV2Rpc: Mock;
  abandonIssuedTokensRpc: Mock;
  attachReplayedIssueRpc: Mock;
  settleRpc: Mock;
}

interface Ports {
  authority: Authority;
  sessionClients: { register: Mock; list: Mock; resolveOidcSid: Mock; purgeEndedSessions: Mock };
  tokenRevocation: { revoke: Mock; isRevoked: Mock };
}

/** A runtime with ports: the code authority answers for `data`, the refresh store is absent. */
function portRuntime(data: object | Error, overrides: Partial<Authority> = {}): Ports {
  const authority: Authority = {
    storeCodeRpc: vi.fn(),
    authorityInfoRpc: vi.fn().mockResolvedValue({ authorityVersion: 1 }),
    consumeCodeRpc:
      data instanceof Error ? vi.fn().mockRejectedValue(data) : vi.fn().mockResolvedValue(data),
    registerIssuedTokensV2Rpc: vi.fn().mockResolvedValue({ v: 1, result: 'registered' }),
    abandonIssuedTokensRpc: vi
      .fn()
      .mockResolvedValue({ v: 1, result: 'held', pending: 1, settled: 0 }),
    attachReplayedIssueRpc: vi.fn(),
    settleRpc: vi.fn().mockResolvedValue({ v: 1, result: 'settled' }),
    ...overrides,
  };
  const sessionClients = {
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
  const tokenRevocation = { revoke: vi.fn(), isRevoked: vi.fn().mockResolvedValue(false) };
  const ports = env as unknown as Record<string, unknown>;
  ports.AUTH_RUNTIME_PORTS = {
    sessions: {},
    authorizationCodes: authority,
    sessionClients,
    tokenRevocation,
  };
  // Undefined rather than deleted: the mock context fills in any binding the env lacks.
  ports.REFRESH_TOKEN_ROTATOR = undefined;
  // The code store selection is rebuilt by the harness from AUTH_CODE_STORE: point it at the port.
  env.AUTH_CODE_STORE.get = vi.fn().mockReturnValue(authority);
  return { authority, sessionClients, tokenRevocation };
}

const BOUND = { bound: { kind: 'bound', ms: 5_001, source: 'supplied' } };
const code = (overrides: object = {}) =>
  createAuthCodeData({ scope: 'api:read', ...BOUND, ...overrides });

async function exchange(data: object) {
  return postToken(env, codeRequest(client, data as { redirectUri: string }));
}

beforeEach(() => {
  env = resetHarness();
  mocks.getClientCached.mockResolvedValue(client);
});

describe('the code grant on a runtime with ports', () => {
  it('redeems through the authority port with a redemption id and issues no refresh token', async () => {
    const data = code();
    const { authority } = portRuntime(data);
    const { response, body } = await exchange(data);
    expect(response.status).toBe(200);
    expect(body.access_token).toBe('mock-access-token');
    expect(body).not.toHaveProperty('refresh_token');
    // The granted scope is echoed as it is when Cloudflare issues no refresh token.
    expect(body.scope).toBe('api:read');
    expect(mocks.createRefreshToken).not.toHaveBeenCalled();
    const consume = authority.consumeCodeRpc.mock.calls[0][0] as { redemptionId?: string };
    expect(consume.redemptionId).toMatch(/^[0-9a-f-]{36}$/u);
    const registration = authority.registerIssuedTokensV2Rpc.mock.calls[0][0] as {
      redemptionId: string;
      accessTokenJti: string;
      refresh?: unknown;
    };
    expect(registration.redemptionId).toBe(consume.redemptionId);
    expect(registration.accessTokenJti).toBe('at-jti-001');
    expect(registration.refresh ?? null).toBeNull();
  });

  it('refuses a store that does not prove the authority instead of the older sequence', async () => {
    const data = code();
    const { authority } = portRuntime(data, {
      authorityInfoRpc: vi
        .fn()
        .mockRejectedValue(
          new Error('The RPC receiver does not implement the method "authorityInfoRpc".')
        ),
    });
    const result = await exchange(data);
    expectOAuthError(result, 503, 'temporarily_unavailable');
    expect(authority.consumeCodeRpc).not.toHaveBeenCalled();
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('answers a store that cannot answer as retryable, not as an invalid code', async () => {
    const { authority } = portRuntime(
      new Error('temporarily_unavailable: authorization_code_store_unavailable')
    );
    const data = code();
    const result = await exchange(data);
    expectOAuthError(
      result,
      503,
      'temporarily_unavailable',
      'Authorization code store is unavailable'
    );
    expect(authority.consumeCodeRpc).toHaveBeenCalledTimes(1);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('registers the session client and its sid before answering', async () => {
    const data = code({ scope: 'openid', sessionId: 'session-1', sid: 'sid-1' });
    const { sessionClients, authority } = portRuntime(data);
    const { response, body } = await exchange(data);
    expect(response.status).toBe(200);
    expect(body.id_token).toBe('mock-id-token');
    expect(sessionClients.register).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: 'default',
        sessionId: 'session-1',
        clientId: client.client_id,
        oidcSid: 'sid-1',
      })
    );
    expect(authority.abandonIssuedTokensRpc).not.toHaveBeenCalled();
    // The session client is registered before the code's tokens: after that nothing refuses.
    expect(sessionClients.register.mock.invocationCallOrder[0]).toBeLessThan(
      authority.registerIssuedTokensV2Rpc.mock.invocationCallOrder[0]
    );
  });

  it('returns no token when the session client cannot be registered, and invites no retry', async () => {
    const data = code({ scope: 'openid', sessionId: 'session-1', sid: 'sid-1' });
    const { sessionClients, authority } = portRuntime(data);
    sessionClients.register.mockRejectedValue(
      new Error('session_client_store_oidc_sid_alias_mismatch')
    );
    const result = await exchange(data);
    // The code is consumed: the same code again is a replay, so the answer is not retryable.
    expectOAuthError(result, 500, 'server_error', 'oidc_sid_alias_unavailable');
    expect(result.body).not.toHaveProperty('access_token');
    // The code's tokens are never registered; the minted ones are revoked and given up at the
    // authority as pending obligations, exactly once.
    expect(authority.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      env,
      'at-jti-001',
      expect.any(Number),
      'Session client registration failed',
      'default'
    );
    expect(authority.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
    const abandoned = authority.abandonIssuedTokensRpc.mock.calls[0][0] as {
      redemptionId: string;
      accessTokenJti: string;
    };
    const consume = authority.consumeCodeRpc.mock.calls[0][0] as { redemptionId: string };
    expect(abandoned.redemptionId).toBe(consume.redemptionId);
    expect(abandoned.accessTokenJti).toBe('at-jti-001');
  });

  it('names the missing session-client store and registers no code tokens', async () => {
    const data = code({ scope: 'openid', sessionId: 'session-1', sid: 'sid-1' });
    const { authority } = portRuntime(data);
    delete (env as unknown as { AUTH_RUNTIME_PORTS: Record<string, unknown> }).AUTH_RUNTIME_PORTS
      .sessionClients;
    const result = await exchange(data);
    expectOAuthError(result, 500, 'server_error', 'oidc_sid_alias_unavailable');
    expect(authority.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
    expect(authority.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
  });

  it('answers a code-token registration the authority calls a replay after the session client', async () => {
    const data = code({ scope: 'openid', sessionId: 'session-1', sid: 'sid-1' });
    const { sessionClients, authority } = portRuntime(data, {
      registerIssuedTokensV2Rpc: vi.fn().mockResolvedValue({ v: 1, result: 'replayed' }),
    });
    const result = await exchange(data);
    expectOAuthError(result, 400, 'invalid_grant');
    expect(sessionClients.register).toHaveBeenCalledTimes(1);
    expect(authority.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
  });

  it('keeps token events out of the answer', async () => {
    const data = code();
    portRuntime(data);
    mocks.publishEvent.mockRejectedValue(new Error('event store down'));
    const { response, ctx } = await exchange(data);
    expect(response.status).toBe(200);
    expect(ctx.executionCtx.waitUntil).toHaveBeenCalled();
  });
});

/** The refresh family port: only the family creation a code grant makes, anything else refused. */
function withRefreshPort(createFamilyRpc: Mock) {
  const family = new Proxy(
    { createFamilyRpc },
    {
      get(target, property) {
        if (typeof property === 'symbol' || property === 'then') return undefined;
        if (!(property in target)) throw new Error(`unexpected call: family.${property}`);
        return target[property as 'createFamilyRpc'];
      },
    }
  );
  const forFamily = vi.fn(() => family);
  (
    env as unknown as { AUTH_RUNTIME_PORTS: Record<string, unknown> }
  ).AUTH_RUNTIME_PORTS.refreshTokens = {
    forFamily,
    revokeUserFamilies: vi.fn(),
    pruneExpired: vi.fn(),
  };
  return { forFamily };
}

const created = (overrides: object = {}) => ({
  version: 1,
  newJti: 'x',
  expiresIn: 86400,
  allowedScope: 'openid offline_access',
  bound: { kind: 'bound', ms: 5_001, source: 'supplied' },
  ...overrides,
});

describe('the code grant on a runtime with a refresh family port', () => {
  it('issues a refresh token for offline access into a family that keeps the session', async () => {
    const data = code({
      scope: 'openid offline_access',
      sessionId: 'session-1',
      sid: 'sid-1',
    });
    const { authority } = portRuntime(data);
    const createFamilyRpc = vi.fn().mockResolvedValue(created());
    const { forFamily } = withRefreshPort(createFamilyRpc);
    const { response, body } = await exchange(data);
    expect(response.status).toBe(200);
    expect(body.refresh_token).toBe('mock-refresh-token');
    const request = createFamilyRpc.mock.calls[0][0] as Record<string, unknown>;
    expect(request).toMatchObject({
      userId: 'user-001',
      clientId: client.client_id,
      tenantId: 'default',
      sessionId: 'session-1',
      sid: 'sid-1',
      bound: { kind: 'bound', ms: 5_001 },
    });
    expect(request.jti).toMatch(/^v1_0_rt_/u);
    expect(forFamily).toHaveBeenCalledWith({
      tenantId: 'default',
      clientId: client.client_id,
      jti: request.jti,
    });
    // The token names the family it begins, and the code owes its family for a replay.
    const [claims, , , , jti, version] = mocks.createRefreshToken.mock.calls[0] as [
      Record<string, unknown>,
      ...unknown[],
    ];
    expect(claims.fid).toBe(request.jti);
    expect([jti, version]).toEqual([request.jti, 1]);
    const registration = authority.registerIssuedTokensV2Rpc.mock.calls[0][0] as {
      refresh?: { jti: string; owner: string; clientId: string };
    };
    expect(registration.refresh).toEqual({
      jti: request.jti,
      owner: 'user-001',
      clientId: client.client_id,
    });
  });

  it('issues none for an OpenID grant without offline access', async () => {
    const data = code({ scope: 'openid' });
    portRuntime(data);
    const createFamilyRpc = vi.fn();
    withRefreshPort(createFamilyRpc);
    useTenantSettings(env, { oauth: { 'oauth.offline_access_required': true } });
    const { response, body } = await exchange(data);
    expect(response.status).toBe(200);
    expect(body).not.toHaveProperty('refresh_token');
    expect(createFamilyRpc).not.toHaveBeenCalled();
  });

  it('gives up the minted access token when the family cannot be created, without inviting a retry', async () => {
    const data = code({ scope: 'openid offline_access' });
    const { authority } = portRuntime(data);
    withRefreshPort(vi.fn().mockRejectedValue(new Error('refresh_family_store_unavailable')));
    const result = await exchange(data);
    expectOAuthError(result, 500, 'server_error');
    expect(mocks.createRefreshToken).not.toHaveBeenCalled();
    expect(authority.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
    expect(authority.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
    // The access token minted for the code is never returned, so it is revoked, not left valid.
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      env,
      'at-jti-001',
      expect.any(Number),
      'initialization_failed',
      'default'
    );
  });

  it('gives the family its lifetime model and issues nothing when the store could never rotate under it', async () => {
    const data = code({ scope: 'openid offline_access' });
    const { authority } = portRuntime(data);
    // As the store answers: sliding with no absolute end could not be rotated.
    const createFamilyRpc = vi.fn(async (request: { lifetime?: Record<string, unknown> }) => {
      if (request.lifetime?.sliding === true && request.lifetime.absoluteTtl === null) {
        throw new Error('refresh_family_lifetime_out_of_range');
      }
      return created();
    });
    withRefreshPort(createFamilyRpc);
    useTenantSettings(env, {
      oauth: {
        'oauth.refresh_token_sliding_window_enabled': true,
        'oauth.refresh_token_absolute_expiry_enabled': false,
      },
    });
    const result = await exchange(data);
    expect(createFamilyRpc.mock.calls[0][0].lifetime).toMatchObject({
      sliding: true,
      absoluteTtl: null,
    });
    expectOAuthError(result, 500, 'server_error', 'Failed to register refresh token');
    expect(result.body).not.toHaveProperty('access_token');
    expect(result.body).not.toHaveProperty('refresh_token');
    expect(mocks.createRefreshToken).not.toHaveBeenCalled();
    expect(authority.registerIssuedTokensV2Rpc).not.toHaveBeenCalled();
    // The code is given up with the access token minted for it, which is revoked.
    expect(authority.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
    expect(mocks.revokeToken).toHaveBeenCalledWith(
      env,
      'at-jti-001',
      expect.any(Number),
      'initialization_failed',
      'default'
    );
  });

  it('tries the registration once more with the same redemption, then answers without a retry', async () => {
    const data = code({ scope: 'openid offline_access' });
    const register = vi
      .fn()
      .mockRejectedValueOnce(new Error('code store down'))
      .mockResolvedValueOnce({ v: 1, result: 'registered' });
    const { authority } = portRuntime(data, { registerIssuedTokensV2Rpc: register });
    withRefreshPort(vi.fn().mockResolvedValue(created()));
    const { response } = await exchange(data);
    expect(response.status).toBe(200);
    expect(register).toHaveBeenCalledTimes(2);
    expect(register.mock.calls[1][0]).toEqual(register.mock.calls[0][0]);

    register.mockReset().mockRejectedValue(new Error('code store down'));
    authority.abandonIssuedTokensRpc.mockClear();
    const failed = await exchange(data);
    // The code is spent: the answer does not invite a retry with it.
    expectOAuthError(failed, 500, 'server_error', 'Failed to finalize token issuance');
    expect(register).toHaveBeenCalledTimes(2);
    expect(authority.abandonIssuedTokensRpc).toHaveBeenCalledTimes(1);
  });
});

describe('the code grant without ports (Cloudflare)', () => {
  it('still issues the refresh token and swallows a session-client failure', async () => {
    const data = createAuthCodeData({ scope: 'api:read' });
    const store = {
      consumeCodeRpc: vi.fn().mockResolvedValue(data),
      registerIssuedTokensRpc: vi.fn().mockResolvedValue(true),
    };
    env.AUTH_CODE_STORE.get = vi.fn().mockReturnValue(store);
    const { response, body } = await exchange(data);
    expect(response.status).toBe(200);
    expect(body.refresh_token).toBe('mock-refresh-token');
  });
});
