/**
 * A0 (§4.3): /introspect admits a marked access token against its account's revocation epoch,
 * on the header and payload its signature verification parsed; an unmarked token, a refresh token
 * and a non-account subject keep exactly the pre-A0 answer. The decision itself is the real
 * admitPresentedAccessToken; only the epoch admission (admitGrant) and the stores are stand-ins.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';

const VERIFIED_HEADER = Symbol.for('authrim.verifiedProtectedHeader');

const mocks = vi.hoisted(() => ({
  parseToken: vi.fn(),
  verifyToken: vi.fn(),
  isTokenRevoked: vi.fn(),
  resolveAccountDataContextFromHono: vi.fn(),
  admitGrant: vi.fn(),
  getRefreshToken: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    resolveEffectiveSettings: async () => ({}),
    getTenantIdFromContext: () => 'tenant-a',
    verifyClientSecretHash: async (secret: string, hash: string) => hash === `hash_${secret}`,
    getKeyByKid: async () => ({ kty: 'RSA', kid: 'key-1', n: 'n', e: 'AQAB' }),
    parseToken: mocks.parseToken,
    verifyToken: mocks.verifyToken,
    isTokenRevoked: mocks.isTokenRevoked,
    getRefreshToken: mocks.getRefreshToken,
    resolveAccountDataContextFromHono: mocks.resolveAccountDataContextFromHono,
    publishEvent: async () => undefined,
    requireDedicatedAdminDatabaseAdapter: () => {
      throw new Error('admin database not configured');
    },
    // The real decision; only the epoch admission is a stand-in.
    admitPresentedAccessToken: (
      env: Env,
      input: Parameters<typeof actual.admitPresentedAccessToken>[1]
    ) => actual.admitPresentedAccessToken(env, input, { admit: mocks.admitGrant }),
  };
});

vi.mock('jose', () => ({
  importJWK: vi.fn(async () => ({})),
  decodeProtectedHeader: vi.fn(() => ({ kid: 'key-1' })),
}));

vi.mock('../request-issuer', () => ({
  getRequestAwareIssuerUrl: () => 'https://op.example.com',
}));

import { introspectHandler } from '../introspect';

function adapter(): DatabaseAdapter {
  return {
    query: vi.fn(async () => []),
    queryOne: vi.fn(async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM oauth_clients')) {
        return params[1] === 'client-a'
          ? { client_id: 'client-a', client_secret_hash: 'hash_secret-a' }
          : null;
      }
      if (sql.includes('FROM identity_accounts')) {
        return {
          account_lifecycle_state: 'active',
          directory_publication_state: 'active',
          subject_lifecycle_state: 'active',
          metadata_json: null,
        };
      }
      return null;
    }),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(async () => []),
    isHealthy: vi.fn(async () => true),
    getType: vi.fn(() => 'd1'),
    close: vi.fn(async () => undefined),
  } as unknown as DatabaseAdapter;
}

const now = () => Math.floor(Date.now() / 1000);

function payload(overrides: Record<string, unknown> = {}) {
  return {
    jti: 'at-1',
    sub: 'user-1',
    aud: 'https://op.example.com',
    scope: 'openid',
    iss: 'https://op.example.com',
    exp: now() + 3600,
    iat: now() - 60,
    client_id: 'client-a',
    token_use: 'access',
    ...overrides,
  };
}

/** What verifyToken returns: the payload carrying the protected header it verified. */
function verified(body: Record<string, unknown>, header?: Record<string, unknown>) {
  const result = { ...body };
  if (header) Object.defineProperty(result, VERIFIED_HEADER, { value: header });
  return result;
}

const MARKED = { alg: 'RS256', typ: 'JWT', kid: 'key-1', authrim_own: 'f', authrim_gb: 1 };
const UNMARKED = { alg: 'RS256', typ: 'JWT', kid: 'key-1', authrim_own: 'f' };

async function introspect(body: Record<string, unknown>, header?: Record<string, unknown>) {
  mocks.parseToken.mockReturnValue(body);
  mocks.verifyToken.mockResolvedValue(verified(body, header));
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    const vars = c as unknown as { set(key: string, value: unknown): void };
    vars.set('tenantId', 'tenant-a');
    vars.set('tenantMetadataContext', { tenantId: 'tenant-a', coreDb: adapter() });
    await next();
  });
  app.post('/introspect', introspectHandler);
  const response = await app.request(
    'https://op.example.com/introspect',
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: 'client-a',
        client_secret: 'secret-a',
        token: 'signed.jwt.token',
      }).toString(),
    },
    { ISSUER_URL: 'https://op.example.com' }
  );
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.isTokenRevoked.mockResolvedValue(false);
  mocks.admitGrant.mockResolvedValue({ outcome: 'allow', revokedAfterMs: null });
  mocks.resolveAccountDataContextFromHono.mockImplementation(
    async (c: { set(key: string, value: unknown): void }, userId: string) => {
      const context = {
        tenantId: 'tenant-a',
        accountId: `account:${userId}`,
        coreDb: adapter(),
        piiDb: adapter(),
      };
      c.set('accountDataContext', context);
      return context;
    }
  );
});

describe('/introspect grant admission (A0)', () => {
  it('admits a marked token with its bound against the token account', async () => {
    const result = await introspect(payload({ authrim_grant_bound_ms: 77 }), MARKED);
    expect(result).toMatchObject({ status: 200, body: { active: true, sub: 'user-1' } });
    expect(mocks.admitGrant).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: 'tenant-a', userId: 'user-1', boundAtMs: 77 },
      expect.anything()
    );
  });

  it('answers active:false for a revoked grant and a malformed bound', async () => {
    mocks.admitGrant.mockResolvedValue({ outcome: 'deny', reason: 'grant_revoked' });
    expect(await introspect(payload({ authrim_grant_bound_ms: 77 }), MARKED)).toEqual({
      status: 200,
      body: { active: false },
    });
    mocks.admitGrant.mockClear();
    expect(await introspect(payload({ authrim_grant_bound_ms: '77' }), MARKED)).toEqual({
      status: 200,
      body: { active: false },
    });
    expect(mocks.admitGrant).not.toHaveBeenCalled();
  });

  it('admits an account whose persisted id is "never_account" like any other (no sentinel)', async () => {
    // The epoch (100) is at or past the bound (77): the grant was revoked.
    mocks.admitGrant.mockImplementation(async (_env: unknown, input: { boundAtMs: number }) =>
      input.boundAtMs <= 100
        ? { outcome: 'deny', reason: 'grant_revoked' }
        : { outcome: 'allow', revokedAfterMs: 100 }
    );
    expect(
      await introspect(payload({ sub: 'never_account', authrim_grant_bound_ms: 77 }), MARKED)
    ).toEqual({ status: 200, body: { active: false } });
    expect(mocks.admitGrant).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: 'tenant-a', userId: 'never_account', boundAtMs: 77 },
      expect.anything()
    );
  });

  it('answers 503 when the authentication state cannot be read', async () => {
    mocks.admitGrant.mockResolvedValue({ outcome: 'unavailable', source: 'authentication_state' });
    expect(await introspect(payload({ authrim_grant_bound_ms: 77 }), MARKED)).toEqual({
      status: 503,
      body: { error: 'server_error', error_description: 'Account state is unavailable' },
    });
  });

  it.each([
    ['an unmarked token (colliding claim)', payload({ authrim_grant_bound_ms: 1 }), UNMARKED],
    ['a pre-A0 header', payload(), { alg: 'RS256', typ: 'JWT', kid: 'key-1' }],
    ['a client credentials token', payload({ sub: 'client:client-a' }), MARKED],
    [
      'a refresh token',
      payload({ token_use: 'refresh', aud: 'client-a', rtv: 1, jti: 'rt-1' }),
      UNMARKED,
    ],
  ])('answers %s exactly as before A0, with no epoch read', async (_label, body, header) => {
    mocks.admitGrant.mockResolvedValue({ outcome: 'deny', reason: 'grant_revoked' });
    if (body.token_use === 'refresh') {
      mocks.getRefreshToken.mockResolvedValue({ family_created_at: Date.now() });
    }
    const result = await introspect(body, header);
    expect(result.status).toBe(200);
    expect(result.body.active).toBe(true);
    expect(mocks.admitGrant).not.toHaveBeenCalled();
  });
});
