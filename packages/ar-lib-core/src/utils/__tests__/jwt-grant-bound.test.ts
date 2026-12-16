import { beforeAll, describe, expect, it, vi } from 'vitest';
import { decodeJwt, decodeProtectedHeader, generateKeyPair, jwtVerify, type CryptoKey } from 'jose';
import {
  createAccessToken,
  createIDToken,
  createRefreshToken,
  createSDJWTIDTokenFromClaims,
  grantBoundMs,
  parseTokenHeader,
} from '../jwt';
import { createSDJWT } from '../sd-jwt';
import { createLogoutToken } from '../../services/backchannel-logout-sender';
import {
  mintedTokenFamilyId,
  ownProtectedHeader,
  TOKEN_FAMILY_ID_INVALID,
  tokenFamilyIds,
} from '../token-family';

const FAMILY_A = 'AAAAAAAAAAAAAAAAAAAAAA';
const FAMILY_B = 'bbbbbbbbbbbbbbbbbbbbb_';

describe('token family ids (AUTHRIM_TOKEN_FAMILY_ID)', () => {
  it('is unset when not configured', () => {
    expect(tokenFamilyIds(undefined)).toEqual({ kind: 'unset' });
    expect(tokenFamilyIds({})).toEqual({ kind: 'unset' });
    expect(mintedTokenFamilyId({})).toBe('unset');
  });

  it('accepts distinct 22-character base64url entries; the first is minted', () => {
    expect(tokenFamilyIds({ AUTHRIM_TOKEN_FAMILY_ID: `${FAMILY_A},${FAMILY_B}` })).toEqual({
      kind: 'configured',
      ids: [FAMILY_A, FAMILY_B],
    });
    expect(mintedTokenFamilyId({ AUTHRIM_TOKEN_FAMILY_ID: `${FAMILY_A},${FAMILY_B}` })).toBe(
      FAMILY_A
    );
  });

  it.each([
    ['empty', ''],
    ['too short', 'AAAA'],
    ['too long', `${FAMILY_A}A`],
    ['non-base64url', 'AAAAAAAAAAAAAAAAAAAAA='],
    ['duplicate', `${FAMILY_A},${FAMILY_A}`],
    ['empty entry', `${FAMILY_A},`],
    ['spaced', `${FAMILY_A}, ${FAMILY_B}`],
    ['reserved unset', 'unset'],
  ])('refuses %s as token_family_id_invalid', (_label, value) => {
    expect(() => tokenFamilyIds({ AUTHRIM_TOKEN_FAMILY_ID: value })).toThrow(
      TOKEN_FAMILY_ID_INVALID
    );
    expect(() => ownProtectedHeader({ AUTHRIM_TOKEN_FAMILY_ID: value }, { alg: 'RS256' })).toThrow(
      TOKEN_FAMILY_ID_INVALID
    );
  });
});

describe('ownProtectedHeader', () => {
  it('adds the marker to the existing header and keeps every member (x5c included)', () => {
    const header = { alg: 'ES256', typ: 'dc+sd-jwt', kid: 'k1', x5c: ['MIIB', 'MIIC'] };
    expect(ownProtectedHeader({ AUTHRIM_TOKEN_FAMILY_ID: FAMILY_A }, header)).toEqual({
      ...header,
      authrim_own: FAMILY_A,
    });
    expect(header).not.toHaveProperty('authrim_own');
  });

  it('writes unset without a configured family', () => {
    expect(ownProtectedHeader(undefined, { alg: 'RS256' })).toEqual({
      alg: 'RS256',
      authrim_own: 'unset',
    });
  });

  it('never carries crit and never accepts a preset marker', () => {
    expect(() => ownProtectedHeader(undefined, { alg: 'RS256', crit: ['x'] })).toThrow(
      'own_protected_header_crit_forbidden'
    );
    expect(() => ownProtectedHeader(undefined, { alg: 'RS256', authrim_own: FAMILY_B })).toThrow(
      'own_protected_header_marker_preset'
    );
  });
});

describe('class-T signers in jwt.ts and sd-jwt.ts', () => {
  let privateKey: CryptoKey;
  let publicKey: CryptoKey;
  const family = { AUTHRIM_TOKEN_FAMILY_ID: `${FAMILY_A},${FAMILY_B}` };
  const claims = {
    iss: 'https://issuer.example.com',
    sub: 'user-1',
    aud: 'client-1',
    scope: 'openid',
    client_id: 'client-1',
  };

  beforeAll(async () => {
    ({ privateKey, publicKey } = await generateKeyPair('RS256'));
  });

  it('marks an unbounded access token with authrim_own only (unmarked)', async () => {
    const { token } = await createAccessToken(claims, privateKey, 'k1', 300, undefined, {
      tokenFamily: family,
    });
    expect(decodeProtectedHeader(token)).toEqual({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'k1',
      authrim_own: FAMILY_A,
    });
    expect(decodeJwt(token)).not.toHaveProperty('authrim_grant_bound_ms');
    expect(grantBoundMs(parseTokenHeader(token), decodeJwt(token))).toBe('unmarked');
  });

  it('accepts a bound ahead of the clock and small epoch-relative bounds, written last', async () => {
    for (const bound of [1, 42, Date.now() + 86_400_000]) {
      const { token } = await createAccessToken(
        { ...claims, authrim_grant_bound_ms: 999 },
        privateKey,
        'k1',
        300,
        undefined,
        { grantBoundMs: bound }
      );
      const header = decodeProtectedHeader(token);
      expect(header).toEqual({
        alg: 'RS256',
        typ: 'JWT',
        kid: 'k1',
        authrim_gb: 1,
        authrim_own: 'unset',
      });
      expect(header).not.toHaveProperty('crit');
      const payload = decodeJwt(token);
      expect(Object.keys(payload).at(-1)).toBe('authrim_grant_bound_ms');
      expect(payload.authrim_grant_bound_ms).toBe(bound);
      expect(grantBoundMs(parseTokenHeader(token), payload)).toBe(bound);
      await expect(jwtVerify(token, publicKey)).resolves.toBeDefined();
    }
  });

  it('cannot be given a header through the claims', async () => {
    const { token } = await createAccessToken(
      { ...claims, authrim_gb: 1, authrim_own: FAMILY_B, crit: ['authrim_gb'] } as never,
      privateKey,
      'k1'
    );
    expect(decodeProtectedHeader(token)).toEqual({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'k1',
      authrim_own: 'unset',
    });
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, Number.NaN])(
    'refuses a bound of %s',
    async (bound) => {
      await expect(
        createAccessToken(claims, privateKey, 'k1', 300, undefined, { grantBoundMs: bound })
      ).rejects.toThrow('grant_bound_invalid');
    }
  );

  it('compares no clock: a bound is accepted whatever Date.now says', async () => {
    vi.useFakeTimers({ now: Date.UTC(2030, 0, 1) });
    try {
      const { token } = await createAccessToken(claims, privateKey, 'k1', 300, undefined, {
        grantBoundMs: 1,
      });
      expect(decodeJwt(token).authrim_grant_bound_ms).toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('marks ID, refresh, SD-JWT ID and logout tokens with authrim_own', async () => {
    const idToken = await createIDToken(
      { iss: claims.iss, sub: 'user-1', aud: 'client-1' },
      privateKey,
      'k1',
      300,
      'RS256',
      { tokenFamily: family }
    );
    expect(decodeProtectedHeader(idToken)).toEqual({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'k1',
      authrim_own: FAMILY_A,
    });
    const refresh = await createRefreshToken(claims, privateKey, 'k1', 300, undefined, 2, {
      tokenFamily: family,
    });
    expect(decodeProtectedHeader(refresh.token)).toMatchObject({ authrim_own: FAMILY_A });

    const sdIdToken = await createSDJWTIDTokenFromClaims(
      { iss: claims.iss, sub: 'user-1', aud: 'client-1', email: 'a@example.com' },
      privateKey,
      'k1',
      300,
      ['email'],
      'RS256',
      { tokenFamily: family }
    );
    expect(decodeProtectedHeader(sdIdToken.split('~')[0])).toEqual({
      alg: 'RS256',
      typ: 'sd+jwt',
      kid: 'k1',
      authrim_own: FAMILY_A,
    });
    const sdJwt = await createSDJWT({ iss: claims.iss, sub: 'user-1' }, privateKey, 'k1', {
      selectiveDisclosureClaims: [],
    });
    expect(decodeProtectedHeader(sdJwt.jwt)).toMatchObject({ authrim_own: 'unset' });

    const logout = await createLogoutToken(
      {
        issuer: claims.iss,
        clientId: 'client-1',
        userId: 'user-1',
        includeSub: true,
        includeSid: false,
        expirationSeconds: 120,
      },
      privateKey,
      'k1'
    );
    expect(decodeProtectedHeader(logout)).toEqual({
      alg: 'RS256',
      typ: 'JWT',
      kid: 'k1',
      authrim_own: 'unset',
    });
  });
});

describe('grantBoundMs', () => {
  const iat = 1_700_000_000;

  it.each([
    ['absent', {}],
    ['a numeric string', { authrim_grant_bound_ms: '1700000000000' }],
    ['null', { authrim_grant_bound_ms: null }],
    ['an object', { authrim_grant_bound_ms: {} }],
    ['below iat*1000', { authrim_grant_bound_ms: iat * 1000 - 5_000 }],
    ['above iat*1000', { authrim_grant_bound_ms: iat * 1000 + 5_000 }],
    ['negative', { authrim_grant_bound_ms: -1 }],
    ['fractional', { authrim_grant_bound_ms: 1.5 }],
  ])('ignores a claim without the header (%s): unmarked', (_label, claim) => {
    expect(grantBoundMs({ alg: 'RS256' } as object, { iat, ...claim })).toBe('unmarked');
  });

  it.each([
    ['missing', {}],
    ['a numeric string', { authrim_grant_bound_ms: '1700000000000' }],
    ['null', { authrim_grant_bound_ms: null }],
    ['an object', { authrim_grant_bound_ms: {} }],
    ['an array', { authrim_grant_bound_ms: [5] }],
    ['a boolean', { authrim_grant_bound_ms: true }],
    ['fractional', { authrim_grant_bound_ms: 1.5 }],
    ['zero', { authrim_grant_bound_ms: 0 }],
    ['negative', { authrim_grant_bound_ms: -1 }],
    ['unsafe', { authrim_grant_bound_ms: Number.MAX_SAFE_INTEGER + 2 }],
  ])('refuses a marked token whose claim is %s: malformed', (_label, claim) => {
    expect(grantBoundMs({ authrim_gb: 1 }, { iat, ...claim })).toBe('malformed');
  });

  it('accepts 1 and E + 1 far below iat*1000, and a bound above it', () => {
    expect(grantBoundMs({ authrim_gb: 1 }, { iat, authrim_grant_bound_ms: 1 })).toBe(1);
    expect(grantBoundMs({ authrim_gb: 1 }, { iat, authrim_grant_bound_ms: 501 })).toBe(501);
    expect(
      grantBoundMs({ authrim_gb: 1 }, { iat, authrim_grant_bound_ms: iat * 1000 + 999_999 })
    ).toBe(iat * 1000 + 999_999);
  });

  it('refuses a marked token without a usable iat, and any other header value', () => {
    expect(grantBoundMs({ authrim_gb: 1 }, { authrim_grant_bound_ms: 5 })).toBe('malformed');
    expect(grantBoundMs({ authrim_gb: 1 }, { iat: 1.5, authrim_grant_bound_ms: 5 })).toBe(
      'malformed'
    );
    for (const value of [0, 2, '1', true, null]) {
      expect(grantBoundMs({ authrim_gb: value }, { iat, authrim_grant_bound_ms: 5 })).toBe(
        'malformed'
      );
    }
  });
});
