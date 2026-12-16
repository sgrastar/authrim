/**
 * Wallet-only scopes (the administrator and identity credential scopes) are refused for every
 * grant of the token endpoint but the wallet's own authorization code grant: device code, CIBA,
 * refresh token (including one whose family already carries the scope, as an older release could
 * issue) and JWT bearer. Unrelated scopes are unaffected.
 */
import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  mocks,
  resetHarness,
  callToken,
  pollingStore,
  DEVICE_GRANT,
  CIBA_GRANT,
  CLIENT_SECRET,
  CLIENT_SECRET_HASH,
  JWT_BEARER_GRANT,
} from './helpers/mut-grants-harness';
import { presentRefreshToken, refresh, RT_SCOPE } from './helpers/mut-grants-refresh-fixture';
import { createMockDurableObjectNamespace, type MockEnv } from './helpers/mocks';
import { createCIBAClient, createPublicClient } from './helpers/fixtures';
import { tokenHandler } from '../token';

void createMockDurableObjectNamespace;
const ADMIN = 'authrim_admin_credential';
const IDENTITY = 'authrim_identity_credential';
const REFUSAL = { error: 'invalid_scope', error_description: 'Scope not allowed for this client' };
const SCOPES = [`openid ${ADMIN}`, `openid ${IDENTITY}`, `openid\t${IDENTITY}`];

let env: MockEnv;
beforeEach(() => {
  env = resetHarness();
});

describe('device code grant', () => {
  const meta = (scope: string) => ({
    device_code: 'dc',
    user_code: 'ABCD-EFGH',
    client_id: 'device-client-001',
    scope,
    status: 'approved',
    sub: 'user-123',
    created_at: Date.now() - 10_000,
    expires_at: Date.now() + 60_000,
  });
  const redeem = (scope: string) => {
    mocks.getClientCached.mockResolvedValue(
      createPublicClient({
        client_id: 'device-client-001',
        grant_types: [DEVICE_GRANT],
        default_resource: 'svc://device-api',
      })
    );
    env.DEVICE_CODE_STORE.get = vi
      .fn()
      .mockReturnValue({ fetch: pollingStore('device_code', meta(scope)) });
    return callToken(tokenHandler, env, {
      grant_type: DEVICE_GRANT,
      device_code: 'dc',
      client_id: 'device-client-001',
    });
  };

  it.each(SCOPES)('refuses an approved code carrying %j', async (scope) => {
    const result = await redeem(scope);
    expect(result.status).toBe(400);
    expect(result.body).toEqual(REFUSAL);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('still issues for unrelated scopes', async () => {
    expect((await redeem('openid profile')).status).toBe(200);
  });
});

describe('CIBA grant', () => {
  const meta = (scope: string) => ({
    auth_req_id: 'ar',
    client_id: 'ciba-client-001',
    scope,
    status: 'approved',
    sub: 'user-123',
    delivery_mode: 'poll',
    interval: 5,
    created_at: Date.now() - 10_000,
    expires_at: Date.now() + 60_000,
    token_issued: false,
  });
  const redeem = (scope: string) => {
    mocks.getClientCached.mockResolvedValue(
      createCIBAClient({
        client_secret_hash: CLIENT_SECRET_HASH,
        token_endpoint_auth_method: 'client_secret_post',
      })
    );
    env.CIBA_REQUEST_STORE.get = vi
      .fn()
      .mockReturnValue({ fetch: pollingStore('auth_req_id', meta(scope)) });
    return callToken(tokenHandler, env, {
      grant_type: CIBA_GRANT,
      auth_req_id: 'ar',
      client_id: 'ciba-client-001',
      client_secret: CLIENT_SECRET,
    });
  };

  it.each(SCOPES)('refuses an approved request carrying %j', async (scope) => {
    const result = await redeem(scope);
    expect(result.status).toBe(400);
    expect(result.body).toEqual(REFUSAL);
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('still issues for unrelated scopes', async () => {
    expect((await redeem('openid profile')).status).toBe(200);
  });
});

describe('refresh token grant', () => {
  it.each(SCOPES)(
    'refuses a family that already carries %j (issued by an older release)',
    async (scope) => {
      const presented = presentRefreshToken(env, { family: { scope } });
      const result = await refresh(env, presented);
      expect(result.status).toBe(400);
      expect(result.body).toEqual(REFUSAL);
      expect(presented.rotateRpc).not.toHaveBeenCalled();
      expect(mocks.createAccessToken).not.toHaveBeenCalled();
    }
  );

  it('refuses a request that names the scope, before the subset check', async () => {
    const presented = presentRefreshToken(env);
    const result = await refresh(env, presented, { scope: `openid ${ADMIN}` });
    expect(result.status).toBe(400);
    expect(result.body).toEqual(REFUSAL);
  });

  it('still refreshes a family without it, and narrows as before', async () => {
    const presented = presentRefreshToken(env);
    expect((await refresh(env, presented)).status).toBe(200);
    expect(RT_SCOPE).toContain('openid');
    const narrowed = await refresh(env, presentRefreshToken(env), { scope: 'openid' });
    expect(narrowed.status).toBe(200);
  });
});

describe('JWT bearer grant', () => {
  const ISSUER = 'https://service.example.com';
  beforeEach(() => {
    mocks.parseTrustedIssuers.mockReturnValue(
      new Map([
        [
          ISSUER,
          {
            issuer: ISSUER,
            jwks_uri: `${ISSUER}/jwks`,
            default_resource: 'svc://service-api',
            allowed_resources: ['svc://service-api'],
          },
        ],
      ])
    );
  });
  const call = (assertionScope: string, requested?: string) => {
    mocks.validateJWTBearerAssertion.mockResolvedValue({
      valid: true,
      claims: {
        iss: ISSUER,
        sub: 'service-account',
        aud: 'https://auth.example.com/token',
        scope: assertionScope,
        resource: ['svc://service-api'],
      },
    });
    return callToken(tokenHandler, env, {
      grant_type: JWT_BEARER_GRANT,
      assertion: 'signed-assertion',
      ...(requested ? { scope: requested } : {}),
    });
  };

  it.each(SCOPES)('refuses an assertion scope %j, requested or inherited', async (scope) => {
    for (const result of [await call(scope), await call(scope, scope)]) {
      expect(result.status).toBe(400);
      expect(result.body).toEqual(REFUSAL);
    }
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('still issues for unrelated scopes', async () => {
    const result = await call('api:read api:write', 'api:read');
    expect(result.status).toBe(200);
    expect(result.body.scope).toBe('api:read');
  });
});
