/* eslint-disable @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-return -- vi.fn() call records are untyped */
/**
 * Token introspection — mutation-testing driven tests.
 *
 * Collaborators (JWT verification, DPoP proof validation, revocation, subject reference, consent)
 * are mocked so each branch of introspectToken / introspectTokenFromContext can be pinned exactly.
 */

import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair } from 'jose';

const mocks = vi.hoisted(() => ({
  verifyToken: vi.fn(),
  isTokenRevoked: vi.fn(),
  validateDPoPProof: vi.fn(),
  getPresentedClientCertificateThumbprint: vi.fn(),
  resolveIssuedTokenAccount: vi.fn(),
  tokenSubjectAccountSource: vi.fn(),
  tokenRecordsUserGrant: vi.fn(),
  pairwiseTokenLacksReference: vi.fn(),
  getClientCached: vi.fn(),
  getTenantIdFromContext: vi.fn(),
  resolveAccountCoreDataContext: vi.fn(),
  resolveAccountDataContextFromHono: vi.fn(),
  createAccountAuthContextFromHono: vi.fn(),
  ensureDatabaseAdapter: vi.fn(),
  accessTokenConsentGrant: vi.fn(),
  findOAuthClientConsentRevocation: vi.fn(),
  isAccessTokenConsentWithdrawn: vi.fn(),
}));

vi.mock('../jwt', () => ({ verifyToken: mocks.verifyToken }));
vi.mock('../kv', () => ({ isTokenRevoked: mocks.isTokenRevoked }));
vi.mock('../dpop', async () => {
  const actual = await vi.importActual<typeof import('../dpop')>('../dpop');
  return { ...actual, validateDPoPProof: mocks.validateDPoPProof };
});
vi.mock('../mtls', () => ({
  getPresentedClientCertificateThumbprint: mocks.getPresentedClientCertificateThumbprint,
}));
vi.mock('../../services/subject-reference', () => ({
  resolveIssuedTokenAccount: mocks.resolveIssuedTokenAccount,
  tokenSubjectAccountSource: mocks.tokenSubjectAccountSource,
  tokenRecordsUserGrant: mocks.tokenRecordsUserGrant,
  pairwiseTokenLacksReference: mocks.pairwiseTokenLacksReference,
}));
vi.mock('../request-cache', () => ({ getClientCached: mocks.getClientCached }));
vi.mock('../../middleware/request-context', () => ({
  getTenantIdFromContext: mocks.getTenantIdFromContext,
}));
vi.mock('../../services/runtime-data-context', () => ({
  resolveAccountCoreDataContext: mocks.resolveAccountCoreDataContext,
  resolveAccountDataContextFromHono: mocks.resolveAccountDataContextFromHono,
}));
vi.mock('../../context/hono-context', () => ({
  createAccountAuthContextFromHono: mocks.createAccountAuthContextFromHono,
}));
vi.mock('../../db', () => ({ ensureDatabaseAdapter: mocks.ensureDatabaseAdapter }));
vi.mock('../../services/oauth-client-consent-revocation', () => ({
  accessTokenConsentGrant: mocks.accessTokenConsentGrant,
  findOAuthClientConsentRevocation: mocks.findOAuthClientConsentRevocation,
  isAccessTokenConsentWithdrawn: mocks.isAccessTokenConsentWithdrawn,
}));

import {
  introspectToken,
  introspectTokenFromContext,
  introspectedTokenClient,
  resolveIntrospectedAccountUserId,
} from '../token-introspection';
import type { Env } from '../../types/env';

const ISSUER = 'https://issuer.example.com';
let jwk: Record<string, unknown>;
let jwk2: Record<string, unknown>;
let tenantCounter = 0;
const nextTenant = () => `tenant-${++tenantCounter}`;

/** A JWT-shaped token whose header carries the given fields (signature is irrelevant: verifyToken is mocked). */
const tokenWithHeader = (header: Record<string, unknown>) =>
  `${btoa(JSON.stringify(header)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')}.e30.sig`;

const baseEnv = (extra: Record<string, unknown> = {}) =>
  ({
    ISSUER_URL: ISSUER,
    PUBLIC_JWK_JSON: JSON.stringify(jwk),
    KEY_ID: 'kid-1',
    ...extra,
  }) as unknown as Env;

const bearer = (token = 'tok') => new Headers({ Authorization: `Bearer ${token}` });

const run = (overrides: Record<string, unknown> = {}) =>
  introspectToken({
    method: 'GET',
    url: 'https://rs.example.com/x',
    headers: bearer(),
    env: baseEnv(),
    tenantId: nextTenant(),
    ...overrides,
  });

const fail = (error: string, description: string, www: string, status: number) => ({
  valid: false,
  error: { error, error_description: description, wwwAuthenticate: www, statusCode: status },
});

beforeAll(async () => {
  const { publicKey } = await generateKeyPair('RS256', { extractable: true });
  jwk = { ...(await exportJWK(publicKey)), kid: 'kid-1', alg: 'RS256', use: 'sig', ext: true };
  const second = await generateKeyPair('RS256', { extractable: true });
  jwk2 = {
    ...(await exportJWK(second.publicKey)),
    kid: 'kid-2',
    alg: 'RS256',
    use: 'sig',
    ext: true,
  };
});

beforeEach(() => {
  vi.resetAllMocks();
  mocks.verifyToken.mockResolvedValue({ sub: 'user-1', client_id: 'client-1' });
  mocks.tokenSubjectAccountSource.mockReturnValue('sub');
  mocks.isTokenRevoked.mockResolvedValue(false);
});

afterEach(() => {
  vi.useRealTimers();
});

describe('Authorization extraction', () => {
  it('rejects a malformed Authorization header', async () => {
    expect(await run({ headers: new Headers({ Authorization: 'Basic abc' }) })).toEqual(
      fail(
        'invalid_request',
        'Invalid Authorization header format. Expected: Bearer <token> or DPoP <token>',
        'Bearer',
        401
      )
    );
  });

  it('rejects a DPoP header without exactly one token', async () => {
    const result = await run({ headers: new Headers({ Authorization: 'DPoP' }) });
    expect(result.error?.error).toBe('invalid_request');
    const result2 = await run({ headers: new Headers({ Authorization: 'DPoP a b' }) });
    expect(result2.error?.error).toBe('invalid_request');
  });

  it('rejects a Bearer header with extra parts', async () => {
    expect(
      (await run({ headers: new Headers({ Authorization: 'Bearer a b' }) })).error?.error
    ).toBe('invalid_request');
  });

  it('rejects an empty bearer token as missing', async () => {
    // Headers trims trailing whitespace, so hand the extractor the raw value.
    const headers = { get: (name: string) => (name === 'Authorization' ? 'Bearer ' : null) };
    expect(await run({ headers })).toEqual(
      fail('invalid_request', 'Missing access token', 'Bearer', 401)
    );
  });

  const missing = fail('invalid_request', 'Missing Authorization header', 'Bearer', 401);

  it('reports a missing Authorization header for GET and for POST without a body', async () => {
    expect(await run({ headers: new Headers() })).toEqual(missing);
    expect(await run({ method: 'POST', headers: new Headers() })).toEqual(missing);
  });

  it('does not read a form body for non-POST requests', async () => {
    const result = await run({
      method: 'GET',
      headers: new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
      body: new URLSearchParams({ access_token: 'tok' }),
    });
    expect(result).toEqual(missing);
    expect(mocks.verifyToken).not.toHaveBeenCalled();
  });

  it('requires the form-urlencoded content type for body tokens', async () => {
    const body = new URLSearchParams({ access_token: 'tok' });
    expect(await run({ method: 'POST', headers: new Headers(), body })).toEqual(missing);
    expect(
      await run({
        method: 'POST',
        headers: new Headers({ 'Content-Type': 'application/json' }),
        body,
      })
    ).toEqual(missing);
  });

  it('requires an access_token field in the form body', async () => {
    expect(
      await run({
        method: 'POST',
        headers: new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' }),
        body: new URLSearchParams({ other: 'x' }),
      })
    ).toEqual(missing);
  });

  it('accepts a body token as a Bearer token (content type may carry a charset)', async () => {
    const tenantId = nextTenant();
    const result = await run({
      method: 'POST',
      tenantId,
      headers: new Headers({
        'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      }),
      body: new URLSearchParams({ access_token: 'body-token' }),
    });
    expect(result).toEqual({ valid: true, claims: { sub: 'user-1', client_id: 'client-1' } });
    expect(mocks.verifyToken.mock.calls[0][0]).toBe('body-token');
    expect(mocks.validateDPoPProof).not.toHaveBeenCalled();
  });

  it('prefers the Authorization header over the form body', async () => {
    await run({
      method: 'POST',
      headers: new Headers({
        Authorization: 'Bearer header-token',
        'Content-Type': 'application/x-www-form-urlencoded',
      }),
      body: new URLSearchParams({ access_token: 'body-token' }),
    });
    expect(mocks.verifyToken.mock.calls[0][0]).toBe('header-token');
  });

  it('requires a non-blank tenant and trims it', async () => {
    expect(await run({ tenantId: '   ' })).toEqual(
      fail('invalid_request', 'Missing tenant context', 'Bearer', 401)
    );
    expect(await run({ tenantId: '' })).toEqual(
      fail('invalid_request', 'Missing tenant context', 'Bearer', 401)
    );
  });
});

describe('verification key selection', () => {
  const keyManagerEnv = (keys: unknown[] | Error, version?: string) => {
    const getAllPublicKeysRpc = vi.fn(async () => {
      if (keys instanceof Error) throw keys;
      return keys;
    });
    const idFromName = vi.fn((name: string) => ({ name }));
    const get = vi.fn(() => ({ getAllPublicKeysRpc }));
    const env = baseEnv({
      KEY_MANAGER: { idFromName, get },
      ...(version === undefined ? {} : { AUTHRIM_CONFIG: { get: vi.fn(async () => version) } }),
    });
    return { env, getAllPublicKeysRpc, idFromName, get };
  };

  it('uses the KeyManager key matching the token kid and a tenant-scoped DO name', async () => {
    const tenantId = nextTenant();
    const other = { ...jwk, kid: 'other' };
    const { env, idFromName } = keyManagerEnv([other, jwk]);
    const result = await run({
      env,
      tenantId: `  ${tenantId}  `,
      headers: bearer(tokenWithHeader({ kid: 'kid-1' })),
    });
    expect(result.valid).toBe(true);
    expect(idFromName).toHaveBeenCalledWith(`${tenantId}-v3`);
    const key = mocks.verifyToken.mock.calls[0][1] as CryptoKey;
    expect(key.type).toBe('public');
  });

  it('falls back to the first key when the token has no kid', async () => {
    const { env, getAllPublicKeysRpc } = keyManagerEnv([jwk, { ...jwk, kid: 'second' }]);
    expect((await run({ env, headers: bearer(tokenWithHeader({})) })).valid).toBe(true);
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(1);
  });

  it('refreshes once when the kid is unknown and uses the refreshed key', async () => {
    const tenantId = nextTenant();
    const { env, getAllPublicKeysRpc } = keyManagerEnv([]);
    getAllPublicKeysRpc
      .mockResolvedValueOnce([{ ...jwk, kid: 'old' }])
      .mockResolvedValueOnce([{ ...jwk, kid: 'old' }, jwk]);
    const result = await run({
      env,
      tenantId,
      headers: bearer(tokenWithHeader({ kid: 'kid-1' })),
    });
    expect(result.valid).toBe(true);
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(2);
  });

  it('verifies with exactly the key whose kid matches (after a refresh too)', async () => {
    const modulusOf = async (key: CryptoKey) =>
      ((await crypto.subtle.exportKey('jwk', key)) as { n: string }).n;
    // direct hit: the matching key is second in the list
    const direct = keyManagerEnv([jwk2, jwk]);
    await run({ env: direct.env, headers: bearer(tokenWithHeader({ kid: 'kid-1' })) });
    expect(await modulusOf(mocks.verifyToken.mock.calls.at(-1)![1])).toBe(jwk.n);
    // after a refresh: the refreshed list holds the match after a non-matching key
    const refreshed = keyManagerEnv([]);
    refreshed.getAllPublicKeysRpc.mockResolvedValueOnce([jwk2]).mockResolvedValueOnce([jwk2, jwk]);
    await run({ env: refreshed.env, headers: bearer(tokenWithHeader({ kid: 'kid-1' })) });
    expect(await modulusOf(mocks.verifyToken.mock.calls.at(-1)![1])).toBe(jwk.n);
    // no kid: the first key wins
    const first = keyManagerEnv([jwk2, jwk]);
    await run({ env: first.env, headers: bearer(tokenWithHeader({})) });
    expect(await modulusOf(mocks.verifyToken.mock.calls.at(-1)![1])).toBe(jwk2.n);
  });

  it('forces a refresh (bypassing the cache) when the kid is unknown to a cached list', async () => {
    const tenantId = nextTenant();
    const { env, getAllPublicKeysRpc } = keyManagerEnv([jwk2]);
    await run({ env, tenantId, headers: bearer(tokenWithHeader({ kid: 'kid-2' })) });
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(1);
    getAllPublicKeysRpc.mockResolvedValue([jwk2, jwk]);
    const result = await run({ env, tenantId, headers: bearer(tokenWithHeader({ kid: 'kid-1' })) });
    expect(result.valid).toBe(true);
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(2);
    // the refreshed list is cached: the next lookup does not call the DO again
    await run({ env, tenantId, headers: bearer(tokenWithHeader({ kid: 'kid-1' })) });
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(2);
  });

  it('decodes URL-safe base64 headers containing slash characters', async () => {
    const kid = '???????>>>';
    const { env } = keyManagerEnv([{ ...jwk2, kid }, jwk]);
    await run({ env, headers: bearer(tokenWithHeader({ kid })) });
    const key = mocks.verifyToken.mock.calls.at(-1)![1] as CryptoKey;
    const { n } = (await crypto.subtle.exportKey('jwk', key)) as { n: string };
    expect(n).toBe(jwk2.n);
  });

  it('falls back to PUBLIC_JWK_JSON when the refreshed list still lacks the kid', async () => {
    const { env, getAllPublicKeysRpc } = keyManagerEnv([{ ...jwk, kid: 'old' }]);
    const result = await run({ env, headers: bearer(tokenWithHeader({ kid: 'missing' })) });
    expect(result.valid).toBe(true);
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(2);
  });

  it('falls back when the refresh returns no keys', async () => {
    const { env, getAllPublicKeysRpc } = keyManagerEnv([]);
    getAllPublicKeysRpc.mockResolvedValueOnce([{ ...jwk, kid: 'old' }]).mockResolvedValueOnce([]);
    const result = await run({ env, headers: bearer(tokenWithHeader({ kid: 'kid-1' })) });
    expect(result.valid).toBe(true);
  });

  it('caches KeyManager keys per tenant and re-reads them after 30 minutes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00Z'));
    const tenantId = nextTenant();
    const { env, getAllPublicKeysRpc } = keyManagerEnv([jwk]);
    const go = () => run({ env, tenantId, headers: bearer(tokenWithHeader({ kid: 'kid-1' })) });
    await go();
    await go();
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2030-01-01T00:29:59Z'));
    await go();
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(1);
    vi.setSystemTime(new Date('2030-01-01T00:30:00Z'));
    await go();
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(2);
  });

  it('does not share the KeyManager cache between tenants', async () => {
    const { env, getAllPublicKeysRpc } = keyManagerEnv([jwk]);
    await run({ env, tenantId: nextTenant() });
    await run({ env, tenantId: nextTenant() });
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(2);
  });

  it('re-reads the keys when the published key version changes', async () => {
    const tenantId = nextTenant();
    const getAllPublicKeysRpc = vi.fn(async () => [jwk]);
    let version = 'v1';
    const env = baseEnv({
      KEY_MANAGER: { idFromName: vi.fn(), get: vi.fn(() => ({ getAllPublicKeysRpc })) },
      AUTHRIM_CONFIG: { get: vi.fn(async () => version) },
    });
    await run({ env, tenantId });
    await run({ env, tenantId });
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(1);
    version = 'v2';
    await run({ env, tenantId });
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(2);
  });

  it('looks the key version up under a tenant-scoped config key and tolerates read failures', async () => {
    const tenantId = nextTenant();
    const configGet = vi.fn(() => Promise.reject(new Error('kv down')));
    const getAllPublicKeysRpc = vi.fn(async () => [jwk]);
    const env = baseEnv({
      KEY_MANAGER: { idFromName: vi.fn(), get: vi.fn(() => ({ getAllPublicKeysRpc })) },
      AUTHRIM_CONFIG: { get: configGet },
    });
    expect((await run({ env, tenantId })).valid).toBe(true);
    expect(configGet).toHaveBeenCalledWith(`v1:key-version:${tenantId}`);
    // A missing version and a failing read both count as the empty version, so the cache holds.
    await run({ env, tenantId });
    expect(getAllPublicKeysRpc).toHaveBeenCalledTimes(1);
  });

  it('uses PUBLIC_JWK_JSON when KeyManager is not bound, errors, or returns nothing', async () => {
    expect((await run({})).valid).toBe(true);
    expect((await run({ env: keyManagerEnv(new Error('do down')).env })).valid).toBe(true);
    expect((await run({ env: keyManagerEnv([]).env })).valid).toBe(true);
  });

  it('falls back when the KeyManager JWK cannot be imported', async () => {
    const { env } = keyManagerEnv([{ kty: 'RSA', kid: 'kid-1' }]);
    expect((await run({ env, headers: bearer(tokenWithHeader({ kid: 'kid-1' })) })).valid).toBe(
      true
    );
  });

  it('ignores an undecodable JWT header and still verifies', async () => {
    expect((await run({ headers: bearer('!!!.e30.sig') })).valid).toBe(true);
    expect((await run({ headers: bearer('opaque') })).valid).toBe(true);
  });

  it('reports a configuration error when no public key can be found', async () => {
    expect(await run({ env: baseEnv({ PUBLIC_JWK_JSON: undefined }) })).toEqual(
      fail('server_error', 'Server configuration error: no public key available', 'Bearer', 500)
    );
    expect(
      await run({
        env: baseEnv({ PUBLIC_JWK_JSON: undefined }),
        headers: new Headers({ Authorization: 'DPoP tok' }),
      })
    ).toEqual(
      fail('server_error', 'Server configuration error: no public key available', 'DPoP', 500)
    );
  });

  it('reports a key load failure for unusable PUBLIC_JWK_JSON', async () => {
    expect(await run({ env: baseEnv({ PUBLIC_JWK_JSON: '{not json' }) })).toEqual(
      fail('server_error', 'Failed to load verification key', 'Bearer', 500)
    );
    expect(
      await run({
        env: baseEnv({ PUBLIC_JWK_JSON: '{not json' }),
        headers: new Headers({ Authorization: 'DPoP tok' }),
      })
    ).toEqual(fail('server_error', 'Failed to load verification key', 'DPoP', 500));
  });

  it('caches the PUBLIC_JWK_JSON key per tenant and key id', async () => {
    const tenantId = nextTenant();
    const keyOf = () => mocks.verifyToken.mock.calls.at(-1)![1];
    await run({ tenantId });
    const first = keyOf();
    await run({ tenantId });
    expect(keyOf()).toBe(first);
    await run({ tenantId, env: baseEnv({ KEY_ID: 'kid-2' }) });
    expect(keyOf()).not.toBe(first);
    // default key id when KEY_ID is unset is stable across calls
    const t2 = nextTenant();
    await run({ tenantId: t2, env: baseEnv({ KEY_ID: undefined }) });
    const defaulted = keyOf();
    await run({ tenantId: t2, env: baseEnv({ KEY_ID: undefined }) });
    expect(keyOf()).toBe(defaulted);
    await run({ tenantId: t2, env: baseEnv({ KEY_ID: 'default' }) });
    expect(keyOf()).toBe(defaulted);
    // another tenant does not reuse the cached key
    await run({ tenantId: nextTenant() });
    expect(keyOf()).not.toBe(first);
  });
});

describe('issuer and signature verification', () => {
  it('verifies against the configured issuer and defaults the audience to it', async () => {
    await run({});
    const [token, , issuer, options] = mocks.verifyToken.mock.calls[0];
    expect(token).toBe('tok');
    expect(issuer).toBe(ISSUER);
    expect(options).toEqual({ audience: ISSUER });
  });

  it('honours an explicit issuer and audience', async () => {
    await run({ issuer: 'https://custom.example.com', audience: ['a', 'b'] });
    const [, , issuer, options] = mocks.verifyToken.mock.calls[0];
    expect(issuer).toBe('https://custom.example.com');
    expect(options).toEqual({ audience: ['a', 'b'] });
  });

  it('fails when no issuer can be determined', async () => {
    expect(await run({ issuer: '' })).toEqual(
      fail('server_error', 'Server configuration error', 'Bearer', 500)
    );
    expect(await run({ issuer: '', headers: new Headers({ Authorization: 'DPoP tok' }) })).toEqual(
      fail('server_error', 'Server configuration error', 'DPoP', 500)
    );
  });

  it('returns a generic invalid_token error when verification fails', async () => {
    mocks.verifyToken.mockRejectedValue(new Error('signature secret detail'));
    expect(await run({})).toEqual(
      fail('invalid_token', 'Invalid or expired token', 'Bearer error="invalid_token"', 401)
    );
    expect(await run({ headers: new Headers({ Authorization: 'DPoP tok' }) })).toEqual(
      fail('invalid_token', 'Invalid or expired token', 'DPoP error="invalid_token"', 401)
    );
  });
});

describe('subject handling', () => {
  const invalidBearer = fail(
    'invalid_token',
    'Invalid or expired token',
    'Bearer error="invalid_token"',
    401
  );

  it('refuses a reference subject unless the caller allowed it', async () => {
    mocks.tokenSubjectAccountSource.mockReturnValue('reference');
    expect(await run({})).toEqual(invalidBearer);
    expect(await run({ allowSubjectReference: false })).toEqual(invalidBearer);
    expect(await run({ headers: new Headers({ Authorization: 'DPoP tok' }) })).toEqual(
      fail('invalid_token', 'Invalid or expired token', 'DPoP error="invalid_token"', 401)
    );
    expect(mocks.resolveIssuedTokenAccount).not.toHaveBeenCalled();
  });

  it('refuses a subject that is not an account id', async () => {
    mocks.tokenSubjectAccountSource.mockReturnValue('none');
    expect(await run({ allowSubjectReference: true })).toEqual(invalidBearer);
  });

  it('skips the subject check when the token has no string sub', async () => {
    mocks.verifyToken.mockResolvedValue({ client_id: 'c' });
    mocks.tokenSubjectAccountSource.mockReturnValue('none');
    expect((await run({})).valid).toBe(true);
    mocks.verifyToken.mockResolvedValue({ sub: 5, client_id: 'c' });
    expect((await run({ allowSubjectReference: true })).valid).toBe(true);
  });

  it('opens an allowed reference subject and returns the account', async () => {
    const tenantId = nextTenant();
    const claims = { sub: 'ref', client_id: 'client-1' };
    mocks.verifyToken.mockResolvedValue(claims);
    mocks.tokenSubjectAccountSource.mockReturnValue('reference');
    mocks.resolveIssuedTokenAccount.mockResolvedValue({ ok: true, userId: 'real-user' });
    const env = baseEnv();
    expect(await run({ allowSubjectReference: true, tenantId, env })).toEqual({
      valid: true,
      claims,
      accountUserId: 'real-user',
    });
    expect(mocks.resolveIssuedTokenAccount).toHaveBeenCalledWith(
      env,
      tenantId,
      'client-1',
      claims,
      false
    );
  });

  it('refuses a reference subject whose token has no client', async () => {
    mocks.verifyToken.mockResolvedValue({ sub: 'ref' });
    mocks.tokenSubjectAccountSource.mockReturnValue('reference');
    expect(await run({ allowSubjectReference: true })).toEqual(invalidBearer);
    mocks.verifyToken.mockResolvedValue({ sub: 'ref', client_id: 7 });
    expect(await run({ allowSubjectReference: true })).toEqual(invalidBearer);
    expect(mocks.resolveIssuedTokenAccount).not.toHaveBeenCalled();
  });

  it('maps account resolution failures', async () => {
    mocks.verifyToken.mockResolvedValue({ sub: 'ref', client_id: 'c' });
    mocks.tokenSubjectAccountSource.mockReturnValue('reference');
    mocks.resolveIssuedTokenAccount.mockResolvedValue({ ok: false, reason: 'invalid' });
    expect(await run({ allowSubjectReference: true })).toEqual(invalidBearer);
    mocks.resolveIssuedTokenAccount.mockResolvedValue({ ok: false, reason: 'unavailable' });
    expect(await run({ allowSubjectReference: true })).toEqual(
      fail(
        'temporarily_unavailable',
        'Account data is unavailable',
        'Bearer error="invalid_token"',
        503
      )
    );
    expect(
      await run({
        allowSubjectReference: true,
        headers: new Headers({ Authorization: 'DPoP tok' }),
      })
    ).toEqual(
      fail(
        'temporarily_unavailable',
        'Account data is unavailable',
        'DPoP error="invalid_token"',
        503
      )
    );
  });
});

describe('DPoP and sender constraints', () => {
  const dpopHeaders = (proof?: string) => {
    const headers = new Headers({ Authorization: 'DPoP tok' });
    if (proof) headers.set('DPoP', proof);
    return headers;
  };

  it('requires a DPoP proof for DPoP tokens', async () => {
    expect(await run({ headers: dpopHeaders() })).toEqual(
      fail(
        'invalid_dpop_proof',
        'DPoP proof is required for DPoP-bound tokens',
        'DPoP error="invalid_dpop_proof"',
        401
      )
    );
  });

  it('validates the proof with the request, token, tenant and client', async () => {
    const tenantId = nextTenant();
    const env = baseEnv();
    mocks.verifyToken.mockResolvedValue({
      sub: 'u',
      azp: 'azp-client',
      client_id: 'cid',
      cnf: { jkt: 'thumb' },
    });
    mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 'thumb' });
    const result = await run({
      method: 'POST',
      url: 'https://rs.example.com/r',
      headers: dpopHeaders('proof'),
      env,
      tenantId,
    });
    expect(result.valid).toBe(true);
    expect(mocks.validateDPoPProof).toHaveBeenCalledWith(
      'proof',
      'POST',
      'https://rs.example.com/r',
      'tok',
      env,
      'azp-client',
      tenantId
    );
  });

  it('falls back to client_id when azp is absent', async () => {
    mocks.verifyToken.mockResolvedValue({ sub: 'u', client_id: 'cid', cnf: { jkt: 't' } });
    mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 't' });
    await run({ headers: dpopHeaders('proof') });
    expect(mocks.validateDPoPProof.mock.calls[0][5]).toBe('cid');
  });

  it('maps proof failures: 401 for a bad proof, 503 when the replay store is down', async () => {
    mocks.validateDPoPProof.mockResolvedValue({
      valid: false,
      error: 'invalid_dpop_proof',
      error_description: 'bad proof',
    });
    expect(await run({ headers: dpopHeaders('p') })).toEqual(
      fail('invalid_dpop_proof', 'bad proof', 'DPoP error="invalid_dpop_proof"', 401)
    );
    mocks.validateDPoPProof.mockResolvedValue({
      valid: false,
      error: 'server_error',
      error_description: 'store down',
    });
    expect(await run({ headers: dpopHeaders('p') })).toEqual(
      fail('server_error', 'store down', 'DPoP error="invalid_dpop_proof"', 503)
    );
    mocks.validateDPoPProof.mockResolvedValue({ valid: false });
    expect(await run({ headers: dpopHeaders('p') })).toEqual(
      fail(
        'invalid_dpop_proof',
        'DPoP proof validation failed',
        'DPoP error="invalid_dpop_proof"',
        401
      )
    );
  });

  it('requires the token to carry a cnf.jkt matching the proof key', async () => {
    mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 'proof-key' });
    mocks.verifyToken.mockResolvedValue({ sub: 'u' });
    const notBound = fail(
      'invalid_token',
      'Access token is not DPoP-bound (missing cnf claim)',
      'DPoP error="invalid_token"',
      401
    );
    expect(await run({ headers: dpopHeaders('p') })).toEqual(notBound);
    mocks.verifyToken.mockResolvedValue({ sub: 'u', cnf: {} });
    expect(await run({ headers: dpopHeaders('p') })).toEqual(notBound);
    mocks.verifyToken.mockResolvedValue({ sub: 'u', cnf: { jkt: 'other' } });
    expect(await run({ headers: dpopHeaders('p') })).toEqual(
      fail(
        'invalid_dpop_proof',
        'DPoP proof JWK does not match token binding',
        'DPoP error="invalid_dpop_proof"',
        401
      )
    );
  });

  it('refuses a DPoP-bound token presented as Bearer', async () => {
    mocks.verifyToken.mockResolvedValue({ sub: 'u', cnf: { jkt: 'x' } });
    expect(await run({})).toEqual(
      fail(
        'invalid_token',
        'This token is DPoP-bound and requires DPoP proof. Use "DPoP" token type instead of "Bearer".',
        'DPoP error="invalid_token"',
        401
      )
    );
    mocks.verifyToken.mockResolvedValue({ sub: 'u', cnf: {} });
    expect((await run({})).valid).toBe(true);
  });

  it('enforces mTLS certificate binding for Bearer and DPoP tokens', async () => {
    mocks.verifyToken.mockResolvedValue({ sub: 'u', cnf: { 'x5t#S256': 'cert-thumb' } });
    const mismatch = (www: string) =>
      fail('invalid_token', 'Client certificate does not match access token binding', www, 401);
    const rawRequest = new Request('https://rs.example.com/x');

    // no raw request
    expect(await run({})).toEqual(mismatch('Bearer error="invalid_token"'));
    expect(mocks.getPresentedClientCertificateThumbprint).not.toHaveBeenCalled();
    // no presented certificate
    mocks.getPresentedClientCertificateThumbprint.mockResolvedValue(undefined);
    expect(await run({ rawRequest })).toEqual(mismatch('Bearer error="invalid_token"'));
    // different certificate
    mocks.getPresentedClientCertificateThumbprint.mockResolvedValue('other');
    expect(await run({ rawRequest })).toEqual(mismatch('Bearer error="invalid_token"'));
    // matching certificate
    mocks.getPresentedClientCertificateThumbprint.mockResolvedValue('cert-thumb');
    expect((await run({ rawRequest })).valid).toBe(true);
    expect(mocks.getPresentedClientCertificateThumbprint).toHaveBeenLastCalledWith(rawRequest);

    // DPoP + mTLS: the DPoP header form is reported on a certificate mismatch
    mocks.verifyToken.mockResolvedValue({
      sub: 'u',
      cnf: { jkt: 'k', 'x5t#S256': 'cert-thumb' },
    });
    mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 'k' });
    mocks.getPresentedClientCertificateThumbprint.mockResolvedValue('other');
    expect(
      await run({ rawRequest, headers: new Headers({ Authorization: 'DPoP tok', DPoP: 'p' }) })
    ).toEqual(mismatch('DPoP error="invalid_token"'));
  });
});

describe('revocation and success', () => {
  it('rejects revoked tokens with the tenant-scoped lookup', async () => {
    const tenantId = nextTenant();
    const env = baseEnv();
    mocks.verifyToken.mockResolvedValue({ sub: 'u', jti: 'jti-1' });
    mocks.isTokenRevoked.mockResolvedValue(true);
    expect(await run({ env, tenantId })).toEqual(
      fail('invalid_token', 'Token has been revoked', 'Bearer error="invalid_token"', 401)
    );
    expect(mocks.isTokenRevoked).toHaveBeenCalledWith(env, 'jti-1', tenantId);
    mocks.verifyToken.mockResolvedValue({ sub: 'u', jti: 'jti-1', cnf: { jkt: 'k' } });
    mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 'k' });
    expect(await run({ headers: new Headers({ Authorization: 'DPoP tok', DPoP: 'p' }) })).toEqual(
      fail('invalid_token', 'Token has been revoked', 'DPoP error="invalid_token"', 401)
    );
  });

  it('only checks revocation for string jtis and accepts unrevoked tokens', async () => {
    mocks.verifyToken.mockResolvedValue({ sub: 'u', jti: 5 });
    mocks.isTokenRevoked.mockResolvedValue(true);
    expect((await run({})).valid).toBe(true);
    expect(mocks.isTokenRevoked).not.toHaveBeenCalled();
    mocks.verifyToken.mockResolvedValue({ sub: 'u', jti: '' });
    expect((await run({})).valid).toBe(true);
    mocks.verifyToken.mockResolvedValue({ sub: 'u', jti: 'j' });
    mocks.isTokenRevoked.mockResolvedValue(false);
    expect(await run({})).toEqual({ valid: true, claims: { sub: 'u', jti: 'j' } });
  });

  it('does not add an accountUserId key when there is none', async () => {
    const result = await run({});
    expect('accountUserId' in result).toBe(false);
  });
});

describe('introspectTokenFromContext', () => {
  const makeContext = (opts: {
    method?: string;
    contentType?: string | null;
    form?: Record<string, unknown> | Error;
    authorization?: string;
    env?: Env;
  }) => {
    const headers = new Headers();
    if (opts.authorization) headers.set('Authorization', opts.authorization);
    const raw = new Request('https://rs.example.com/resource', { headers });
    return {
      req: {
        method: opts.method ?? 'GET',
        url: 'https://rs.example.com/resource',
        header: (name: string) =>
          name === 'Content-Type' ? (opts.contentType ?? undefined) : undefined,
        parseBody: vi.fn(async () => {
          if (opts.form instanceof Error) throw opts.form;
          return opts.form ?? {};
        }),
        raw: {
          headers: new Headers({
            ...(opts.authorization ? { Authorization: opts.authorization } : {}),
            ...(opts.contentType ? { 'Content-Type': opts.contentType } : {}),
          }),
        } as unknown as Request,
      },
      env: opts.env ?? baseEnv(),
      __raw: raw,
    } as unknown as Parameters<typeof introspectTokenFromContext>[0];
  };

  beforeEach(() => {
    mocks.getTenantIdFromContext.mockImplementation(() => nextTenant());
    mocks.getClientCached.mockResolvedValue({ enabled: true });
    mocks.tokenRecordsUserGrant.mockReturnValue(false);
  });

  it('passes a form body to introspection (string fields only)', async () => {
    const c = makeContext({
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      form: { access_token: 'form-token', file: new Blob(['x']), n: 5 },
    });
    const result = await introspectTokenFromContext(c);
    expect(result.valid).toBe(true);
    expect(mocks.verifyToken.mock.calls[0][0]).toBe('form-token');
    expect(c.req.parseBody).toHaveBeenCalledTimes(1);
  });

  it('does not parse the body for GET, other content types or a missing content type', async () => {
    for (const [method, contentType] of [
      ['GET', 'application/x-www-form-urlencoded'],
      ['POST', 'application/json'],
      ['POST', null],
    ] as const) {
      const c = makeContext({ method, contentType, form: { access_token: 'x' } });
      const result = await introspectTokenFromContext(c);
      expect(result.error?.error_description).toBe('Missing Authorization header');
      expect(c.req.parseBody).not.toHaveBeenCalled();
    }
  });

  it('continues without a body when the form cannot be parsed', async () => {
    const c = makeContext({
      method: 'POST',
      contentType: 'application/x-www-form-urlencoded',
      form: new Error('bad body'),
    });
    expect((await introspectTokenFromContext(c)).error?.error_description).toBe(
      'Missing Authorization header'
    );
  });

  it('forwards audience, issuer and allowSubjectReference', async () => {
    const c = makeContext({ authorization: 'Bearer tok' });
    await introspectTokenFromContext(c, {
      audience: 'aud',
      issuer: 'https://custom.example.com',
      allowSubjectReference: true,
    });
    const [, , issuer, options] = mocks.verifyToken.mock.calls[0];
    expect(issuer).toBe('https://custom.example.com');
    expect(options).toEqual({ audience: 'aud' });
  });

  it('returns introspection failures untouched', async () => {
    const result = await introspectTokenFromContext(makeContext({}));
    expect(result).toEqual(fail('invalid_request', 'Missing Authorization header', 'Bearer', 401));
    expect(mocks.getClientCached).not.toHaveBeenCalled();
  });

  const invalidToken = fail(
    'invalid_token',
    'The access token is invalid',
    'Bearer error="invalid_token"',
    401
  );

  it('rejects tokens whose client is disabled or that carry no client id', async () => {
    const c = makeContext({ authorization: 'Bearer tok' });
    mocks.getClientCached.mockResolvedValue({ enabled: false });
    expect(await introspectTokenFromContext(c)).toEqual(invalidToken);
    expect(mocks.getClientCached).toHaveBeenCalledWith(c, c.env, 'client-1', {
      includeDisabled: true,
    });
    mocks.verifyToken.mockResolvedValue({ sub: 'u' });
    expect(await introspectTokenFromContext(c)).toEqual(invalidToken);
    mocks.verifyToken.mockResolvedValue({ sub: 'u', client_id: 9 });
    expect(await introspectTokenFromContext(c)).toEqual(invalidToken);
  });

  it('accepts a token whose client is unregistered (null) and reads azp when client_id is absent', async () => {
    const c = makeContext({ authorization: 'Bearer tok' });
    mocks.getClientCached.mockResolvedValue(null);
    expect((await introspectTokenFromContext(c)).valid).toBe(true);
    mocks.verifyToken.mockResolvedValue({ sub: 'u', azp: 'azp-client' });
    await introspectTokenFromContext(c);
    expect(mocks.getClientCached).toHaveBeenLastCalledWith(c, c.env, 'azp-client', {
      includeDisabled: true,
    });
  });

  describe('consent withdrawal', () => {
    const consentSetup = () => {
      mocks.tokenRecordsUserGrant.mockReturnValue(true);
      mocks.accessTokenConsentGrant.mockReturnValue({ clientId: 'consent-client' });
      mocks.createAccountAuthContextFromHono.mockReturnValue({ coreAdapter: 'hono-adapter' });
      mocks.findOAuthClientConsentRevocation.mockResolvedValue('withdrawal-row');
      mocks.isAccessTokenConsentWithdrawn.mockReturnValue(false);
    };

    it('returns the result when the consent is intact', async () => {
      consentSetup();
      const tenantId = 'consent-tenant';
      mocks.getTenantIdFromContext.mockReturnValue(tenantId);
      const c = makeContext({ authorization: 'Bearer tok' });
      const result = await introspectTokenFromContext(c);
      expect(result.valid).toBe(true);
      expect(mocks.resolveAccountDataContextFromHono).toHaveBeenCalledWith(c, 'user-1');
      expect(mocks.createAccountAuthContextFromHono).toHaveBeenCalledWith(c, tenantId);
      expect(mocks.findOAuthClientConsentRevocation).toHaveBeenCalledWith('hono-adapter', {
        tenantId,
        userId: 'user-1',
        clientId: 'consent-client',
      });
      expect(mocks.isAccessTokenConsentWithdrawn).toHaveBeenCalledWith(
        'withdrawal-row',
        expect.objectContaining({ sub: 'user-1' })
      );
    });

    it('rejects a token whose consent was withdrawn', async () => {
      consentSetup();
      mocks.isAccessTokenConsentWithdrawn.mockReturnValue(true);
      expect(
        await introspectTokenFromContext(makeContext({ authorization: 'Bearer tok' }))
      ).toEqual(invalidToken);
    });

    it('reads the Core database only when requested', async () => {
      consentSetup();
      const tenantId = 'core-only-tenant';
      mocks.getTenantIdFromContext.mockReturnValue(tenantId);
      mocks.resolveAccountCoreDataContext.mockResolvedValue({ coreDb: 'core-db' });
      mocks.ensureDatabaseAdapter.mockReturnValue('core-adapter');
      const c = makeContext({ authorization: 'Bearer tok' });
      const result = await introspectTokenFromContext(c, { consentFromAccountCoreOnly: true });
      expect(result.valid).toBe(true);
      expect(mocks.resolveAccountCoreDataContext).toHaveBeenCalledWith(c.env, {
        tenantId,
        accountId: 'user-1',
      });
      expect(mocks.ensureDatabaseAdapter).toHaveBeenCalledWith(
        'core-db',
        'token-introspection-consent'
      );
      expect(mocks.findOAuthClientConsentRevocation.mock.calls[0][0]).toBe('core-adapter');
      expect(mocks.resolveAccountDataContextFromHono).not.toHaveBeenCalled();
    });

    it('uses the account opened from a subject reference', async () => {
      consentSetup();
      mocks.verifyToken.mockResolvedValue({ sub: 'ref', client_id: 'client-1' });
      mocks.tokenSubjectAccountSource.mockReturnValue('reference');
      mocks.resolveIssuedTokenAccount.mockResolvedValue({ ok: true, userId: 'real-user' });
      const c = makeContext({ authorization: 'Bearer tok' });
      await introspectTokenFromContext(c, { allowSubjectReference: true });
      expect(mocks.resolveAccountDataContextFromHono).toHaveBeenCalledWith(c, 'real-user');
      expect(mocks.findOAuthClientConsentRevocation.mock.calls[0][1].userId).toBe('real-user');
    });

    it('rejects a token that has no user or no consent client', async () => {
      consentSetup();
      mocks.verifyToken.mockResolvedValue({ client_id: 'client-1' });
      mocks.tokenSubjectAccountSource.mockReturnValue('sub');
      expect(
        await introspectTokenFromContext(makeContext({ authorization: 'Bearer tok' }))
      ).toEqual(invalidToken);
      mocks.verifyToken.mockResolvedValue({ sub: 'user-1', client_id: 'client-1' });
      mocks.accessTokenConsentGrant.mockReturnValue({ clientId: '' });
      expect(
        await introspectTokenFromContext(makeContext({ authorization: 'Bearer tok' }))
      ).toEqual(invalidToken);
      expect(mocks.findOAuthClientConsentRevocation).not.toHaveBeenCalled();
    });

    it('returns 503 when the consent state cannot be read', async () => {
      consentSetup();
      mocks.findOAuthClientConsentRevocation.mockRejectedValue(new Error('db down'));
      expect(
        await introspectTokenFromContext(makeContext({ authorization: 'Bearer tok' }))
      ).toEqual(
        fail(
          'temporarily_unavailable',
          'Consent state is unavailable',
          'Bearer error="invalid_token"',
          503
        )
      );
    });
  });
});

describe('resolveIntrospectedAccountUserId', () => {
  const valid = (claims: Record<string, unknown>, extra = {}) => ({
    valid: true,
    claims,
    ...extra,
  });

  it('is null for invalid results, missing claims and non-string or empty subs', () => {
    expect(resolveIntrospectedAccountUserId({ valid: false, claims: { sub: 'u' } }, {})).toBeNull();
    expect(resolveIntrospectedAccountUserId({ valid: true }, {})).toBeNull();
    expect(resolveIntrospectedAccountUserId(valid({ sub: 5 }), {})).toBeNull();
    expect(resolveIntrospectedAccountUserId(valid({ sub: '' }), {})).toBeNull();
    expect(resolveIntrospectedAccountUserId(valid({}), {})).toBeNull();
  });

  it('prefers the opened account', () => {
    expect(resolveIntrospectedAccountUserId(valid({ sub: 'ref' }, { accountUserId: 'acct' }))).toBe(
      'acct'
    );
  });

  it('never treats an unopened reference as the account', () => {
    expect(
      resolveIntrospectedAccountUserId(valid({ sub: 'ref', authrim_subject_ref: 'sealed' }), {})
    ).toBeNull();
    expect(
      resolveIntrospectedAccountUserId(valid({ sub: 'ref', authrim_subject_ref: '' }), {})
    ).toBeNull();
  });

  it('needs a client that is not given pairwise subjects', () => {
    mocks.pairwiseTokenLacksReference.mockReturnValue(false);
    expect(resolveIntrospectedAccountUserId(valid({ sub: 'u' }))).toBeNull();
    expect(resolveIntrospectedAccountUserId(valid({ sub: 'u' }), null)).toBeNull();
    expect(resolveIntrospectedAccountUserId(valid({ sub: 'u' }), {})).toBe('u');
    mocks.pairwiseTokenLacksReference.mockReturnValue(true);
    expect(
      resolveIntrospectedAccountUserId(valid({ sub: 'u' }), { subject_type: 'pairwise' })
    ).toBeNull();
  });
});

describe('introspectedTokenClient', () => {
  const c = {} as Parameters<typeof introspectedTokenClient>[0];
  const withEnv = { env: baseEnv() } as unknown as Parameters<typeof introspectedTokenClient>[0];

  it('only reads the client of a valid token with a client id and no opened reference', async () => {
    mocks.getClientCached.mockResolvedValue({ subject_type: 'public' });
    expect(
      await introspectedTokenClient(withEnv, { valid: true, claims: { client_id: 'c1' } })
    ).toEqual({ subject_type: 'public' });
    expect(mocks.getClientCached).toHaveBeenCalledWith(withEnv, withEnv.env, 'c1');
    mocks.getClientCached.mockClear();

    for (const result of [
      { valid: false, claims: { client_id: 'c1' } },
      { valid: true, claims: { client_id: 'c1' }, accountUserId: 'a' },
      { valid: true, claims: { client_id: 5 } },
      { valid: true, claims: { client_id: '' } },
      { valid: true, claims: {} },
      { valid: true },
    ]) {
      expect(await introspectedTokenClient(c, result)).toBeNull();
    }
    expect(mocks.getClientCached).not.toHaveBeenCalled();
  });
});
