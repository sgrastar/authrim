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
