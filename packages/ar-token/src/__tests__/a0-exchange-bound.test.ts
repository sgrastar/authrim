/**
 * A0 (§4.5) Token Exchange: the bound the exchanged token carries, the admission of its source
 * and actor, the recheck before the response, and D16 for an ID-JAG subject.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ISSUER,
  SERVICE_CLIENT,
  baseClient,
  body,
  exchangeContext,
  expectError,
  keyEnv,
  m,
  resetExchange,
  settingsOverrides,
  userSubject,
} from './helpers/mut-exchange-harness';

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const h = await import('./helpers/mut-exchange-harness');
  return h.mockCore(await importOriginal());
});
vi.mock('../external-id-jag-verifier', async () =>
  (await import('./helpers/mut-exchange-harness')).mockJagVerifier()
);

import { tokenHandler } from '../token';

const AT_TYPE = 'urn:ietf:params:oauth:token-type:access_token';
const ID_TOKEN_TYPE = 'urn:ietf:params:oauth:token-type:id_token';
const ID_JAG = 'urn:ietf:params:oauth:token-type:id-jag';
const SUBJECT_REVOKED = 'Subject token is invalid or revoked';
const ACTOR_REVOKED = 'Actor token is invalid or revoked';
const UNAVAILABLE = 'Authentication state is unavailable';
const REFUSED = 'Assertion issuer is not accepted';
const IDP = 'https://idp.example';
const FAMILY = 'AAAAAAAAAAAAAAAAAAAAAA';
const IAT = Math.floor(Date.now() / 1000) - 60;
const MARKED_HEADER = { alg: 'RS256', kid: 'kid-main', authrim_own: FAMILY, authrim_gb: 1 };

async function exchange(
  bodyOverrides: Record<string, unknown> = {},
  env: Record<string, unknown> = {}
): Promise<Response> {
  return tokenHandler(exchangeContext(bodyOverrides, { env: { ...(await keyEnv()), ...env } }));
}

/** The signing options the exchanged token was created with. */
function mintOptions(): Record<string, unknown> {
  expect(m.createAccessToken).toHaveBeenCalledTimes(1);
  return m.createAccessToken.mock.calls[0][5] as Record<string, unknown>;
}

function admittedBounds(): unknown[] {
  return m.admitGrant.mock.calls.map((call) => (call[1] as { boundAtMs: unknown }).boundAtMs);
}

describe('A0 exchange: an account-bearing first-party subject', () => {
  beforeEach(() => resetExchange());

  it('carries a marked source bound unchanged, admitted and rechecked with it', async () => {
    m.parseTokenHeader.mockReturnValue(MARKED_HEADER);
    m.parseToken.mockReturnValue(userSubject({ iat: IAT, authrim_grant_bound_ms: 5_000 }));
    m.admitGrant.mockResolvedValue({ outcome: 'allow', revokedAfterMs: 9_000 });
    const response = await exchange({}, { AUTHRIM_TOKEN_FAMILY_ID: FAMILY });
    expect(response.status).toBe(200);
    // No clamp: a marked bound is not raised or lowered by the epoch.
    expect(mintOptions()).toMatchObject({
      grantBoundMs: 5_000,
      tokenFamily: expect.anything() as unknown,
    });
    expect(admittedBounds()).toEqual([5_000, 5_000]);
    expect(m.admitGrant.mock.calls[0][1]).toMatchObject({ tenantId: 'default', userId: 'user-1' });
    expect(m.revokeToken).not.toHaveBeenCalled();
  });

  it('admits an unmarked source at iat and clamps the minted bound to E + 1', async () => {
    m.parseToken.mockReturnValue(userSubject({ iat: IAT }));
    m.admitGrant.mockResolvedValue({ outcome: 'allow', revokedAfterMs: 2_000 });
    expect((await exchange()).status).toBe(200);
    expect(admittedBounds()[0]).toBe(IAT * 1000);
    expect(mintOptions()).toMatchObject({ grantBoundMs: 2_001 });
  });

  it('admits an unmarked ID token at min(auth_time, iat)', async () => {
    settingsOverrides.tokens = {
      'tokens.exchange_allowed_subject_token_types': 'access_token,id_token',
    };
    m.parseToken.mockReturnValue(
      userSubject({
        token_use: undefined,
        authrim_subject_account: true,
        iat: IAT,
        auth_time: IAT - 600,
      })
    );
    expect((await exchange({ subject_token_type: ID_TOKEN_TYPE })).status).toBe(200);
    expect(admittedBounds()[0]).toBe((IAT - 600) * 1000);
  });

  it('refuses a malformed mark without reading the authentication state', async () => {
    m.parseTokenHeader.mockReturnValue(MARKED_HEADER);
    m.parseToken.mockReturnValue(userSubject({ authrim_grant_bound_ms: 'x' }));
    await expectError(
      await exchange({}, { AUTHRIM_TOKEN_FAMILY_ID: FAMILY }),
      400,
      'invalid_grant',
      SUBJECT_REVOKED
    );
    expect(m.admitGrant).not.toHaveBeenCalled();
  });

  it('refuses a revoked grant and answers 503 when the state cannot be read', async () => {
    m.admitGrant.mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    await expectError(await exchange(), 400, 'invalid_grant', SUBJECT_REVOKED);
    m.admitGrant.mockResolvedValueOnce({ outcome: 'unavailable', source: 'authentication_state' });
    await expectError(await exchange(), 503, 'temporarily_unavailable', UNAVAILABLE);
  });

  it('revokes the signed token when the recheck refuses, and returns no token', async () => {
    m.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    const response = await exchange();
    expect(response.status).toBe(400);
    expect(await body(response)).toEqual({
      error: 'invalid_grant',
      error_description: SUBJECT_REVOKED,
    });
    expect(m.revokeToken).toHaveBeenCalledWith(
      expect.anything(),
      'at-jti-1',
      3600,
      'token_exchange_not_issued',
      'default'
    );
  });

  it('revokes the signed token when the recheck cannot read the state', async () => {
    m.admitGrant
      .mockResolvedValueOnce({ outcome: 'allow', revokedAfterMs: null })
      .mockResolvedValueOnce({ outcome: 'unavailable', source: 'core' });
    expect((await exchange()).status).toBe(503);
    expect(m.revokeToken).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['user', 'user-9', ['user-9', 'user-9']],
    ['artifact', 'artifact-1', []],
  ])(
    'admits an elevation grant subject only when it targets a user (%s)',
    async (type, id, admitted) => {
      m.parseToken.mockReturnValue(
        userSubject({
          sub: id,
          client_id: 'authrim-approval-grant',
          token_use: 'elevation_grant_subject',
        })
      );
      m.resolveElevationGrantSubjectToken.mockResolvedValue({
        grant: { public_grant_id: 'egr_1', resource_class: 'profile', redaction_level: 'masked' },
        request: {
          public_request_id: 'apr_1',
          investigation_id: 'inv_1',
          target_subject_type: type,
          target_subject_id: id,
          requester_subject_type: 'admin_user',
          requester_subject_id: 'admin-1',
        },
        authorizationDetails: [{ type: 'authrim_break_glass' }],
        actClaim: { sub: 'admin_user:admin-1', client_id: SERVICE_CLIENT },
      });
      const response = await exchange({
        subject_token_type: 'urn:authrim:token-type:elevation-grant',
      });
      expect(response.status).toBe(200);
      const users = m.admitGrant.mock.calls.map((call) => (call[1] as { userId: string }).userId);
      expect(users).toEqual(admitted);
      if (admitted.length === 0) expect(mintOptions()).not.toHaveProperty('grantBoundMs');
    }
  );
});

describe('A0 exchange: subjects that name no account', () => {
  beforeEach(() => resetExchange());

  it('mints a client credentials subject with no bound and no admission', async () => {
    m.parseToken.mockReturnValue(userSubject({ sub: `client:${SERVICE_CLIENT}` }));
    expect((await exchange()).status).toBe(200);
    expect(mintOptions()).not.toHaveProperty('grantBoundMs');
    expect(mintOptions()).toHaveProperty('tokenFamily');
    expect(m.admitGrant).not.toHaveBeenCalled();
    expect(m.tier2BoundMs).not.toHaveBeenCalled();
  });

  it('clamps an external subject with no account here to its Tier-2 bound', async () => {
    m.parseToken.mockReturnValue(
      userSubject({ sub: 'external-subject', authrim_subject_issuer: 'https://trusted.example' })
    );
    m.resolveAccountDataContextFromHono.mockRejectedValue(
      new Error('account_data_route_not_found')
    );
    m.tier2BoundMs.mockResolvedValue({ kind: 'bound', ms: 7 });
    expect((await exchange()).status).toBe(200);
    expect(m.admitGrant).not.toHaveBeenCalled();
    expect(mintOptions()).toMatchObject({ grantBoundMs: 7 });
  });

  it('mints unmarked when the Tier-2 bound of such a subject cannot be read', async () => {
    m.parseToken.mockReturnValue(
      userSubject({ sub: 'external-subject', authrim_subject_issuer: 'https://trusted.example' })
    );
    m.resolveAccountDataContextFromHono.mockRejectedValue(
      new Error('account_data_route_not_found')
    );
    m.tier2BoundMs.mockResolvedValue({ kind: 'unmarked' });
    expect((await exchange()).status).toBe(200);
    expect(mintOptions()).not.toHaveProperty('grantBoundMs');
  });
});

describe('A0 exchange: the actor', () => {
  beforeEach(() => {
    resetExchange();
    m.getClientCached.mockImplementation(async (_c: unknown, _e: unknown, id: string) =>
      id === SERVICE_CLIENT ? baseClient() : id === 'actor-app' ? { client_id: id } : null
    );
  });

  const userActor = (overrides: Record<string, unknown> = {}) => ({
    iss: ISSUER,
    sub: 'user-2',
    client_id: 'actor-app',
    aud: [SERVICE_CLIENT],
    token_use: 'access',
    jti: 'actor-jti',
    iat: IAT,
    exp: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  });

  function tokens(actor: Record<string, unknown>): void {
    m.parseToken.mockImplementation((token: string) =>
      token === 'actor-token' ? actor : userSubject()
    );
  }

  const withActor = { actor_token: 'actor-token', actor_token_type: AT_TYPE };

  it('admits an account-bearing actor against its own account and rechecks it', async () => {
    m.derivedSubject.value = 'user-2';
    tokens(userActor());
    expect((await exchange(withActor)).status).toBe(200);
    const users = m.admitGrant.mock.calls.map((call) => (call[1] as { userId: string }).userId);
    // Subject admit, actor admit, then both rechecks.
    expect(users).toEqual(['user-1', 'user-2', 'user-1', 'user-2']);
  });

  it('refuses an actor whose grant was revoked (actor_grant_revoked)', async () => {
    m.derivedSubject.value = 'user-2';
    tokens(userActor());
    m.admitGrant.mockImplementation(async (_env: unknown, input: { userId: string }) =>
      input.userId === 'user-2'
        ? { outcome: 'deny', reason: 'grant_revoked' }
        : { outcome: 'allow', revokedAfterMs: null }
    );
    await expectError(await exchange(withActor), 400, 'invalid_grant', ACTOR_REVOKED);
  });

  describe('an externally asserted actor (an Authrim JWT-bearer or ID-JAG descendant)', () => {
    const externalActor = () =>
      userActor({ sub: 'user-2', authrim_subject_issuer: 'https://trusted.example' });

    it('that names a tenant account is admitted: a revoked grant is refused', async () => {
      m.derivedSubject.value = 'user-2';
      tokens(externalActor());
      m.admitGrant.mockImplementation(async (_env: unknown, input: { userId: string }) =>
        input.userId === 'user-2'
          ? { outcome: 'deny', reason: 'grant_revoked' }
          : { outcome: 'allow', revokedAfterMs: null }
      );
      await expectError(await exchange(withActor), 400, 'invalid_grant', ACTOR_REVOKED);
      expect(m.createAccessToken).not.toHaveBeenCalled();
    });

    it('that names a tenant account answers 503 when its admission cannot be read', async () => {
      m.derivedSubject.value = 'user-2';
      tokens(externalActor());
      m.admitGrant.mockImplementation(async (_env: unknown, input: { userId: string }) =>
        input.userId === 'user-2'
          ? { outcome: 'unavailable' }
          : { outcome: 'allow', revokedAfterMs: null }
      );
      await expectError(
        await exchange(withActor),
        503,
        'temporarily_unavailable',
        'Authentication state is unavailable'
      );
      expect(m.createAccessToken).not.toHaveBeenCalled();
    });

    it('that names a tenant account is rechecked before the response', async () => {
      m.derivedSubject.value = 'user-2';
      tokens(externalActor());
      expect((await exchange(withActor)).status).toBe(200);
      const users = m.admitGrant.mock.calls.map((call) => (call[1] as { userId: string }).userId);
      expect(users).toEqual(['user-1', 'user-2', 'user-1', 'user-2']);
    });

    it('that names no tenant account is not admitted and still succeeds', async () => {
      tokens(externalActor());
      m.resolveAccountDataContext.mockRejectedValue(new Error('account_data_route_not_found'));
      expect((await exchange(withActor)).status).toBe(200);
      const users = m.admitGrant.mock.calls.map((call) => (call[1] as { userId: string }).userId);
      expect(users).toEqual(['user-1', 'user-1']);
    });

    it('that was an account (deleted, state kept) is refused', async () => {
      tokens(externalActor());
      m.resolveAccountDataContext.mockRejectedValue(new Error('account_data_route_not_found'));
      m.readAccountAuthenticationState.mockResolvedValue({ lifecycle: 'deleted' });
      await expectError(await exchange(withActor), 400, 'invalid_grant', ACTOR_REVOKED);
    });
  });

  describe('the request account cache (real resolveAccountDataContextFromHono)', () => {
    type Core = typeof import('@authrim/ar-lib-core');

    /** The handler on a context whose request account is resolved by the real cache rule. */
    async function exchangeWithRealCache(actor: Record<string, unknown>) {
      const core = await vi.importActual<Core>('@authrim/ar-lib-core');
      m.resolveAccountDataContextFromHono.mockImplementation(
        core.resolveAccountDataContextFromHono
      );
      tokens(actor);
      const context = exchangeContext({ ...withActor }, { env: await keyEnv() });
      // What the real resolution of the subject leaves on the request (its database read is
      // outside this test): the subject's account, cached.
      context.set(
        'accountDataContext' as never,
        {
          tenantId: 'default',
          accountId: 'account:user-1',
        } as never
      );
      const response = await tokenHandler(context);
      return { response, context };
    }

    it('accepts a subject and an actor that name different accounts; the request keeps the subject', async () => {
      m.derivedSubject.value = 'user-2';
      const { response, context } = await exchangeWithRealCache(userActor());
      expect(response.status).toBe(200);
      expect(m.resolveAccountDataContext).toHaveBeenCalledWith(expect.anything(), {
        tenantId: 'default',
        accountId: 'user-2',
      });
      expect(context.get('accountDataContext' as never)).toMatchObject({
        accountId: 'account:user-1',
      });
      const users = m.admitGrant.mock.calls.map((call) => (call[1] as { userId: string }).userId);
      expect(users).toEqual(['user-1', 'user-2', 'user-1', 'user-2']);
    });

    it('accepts a subject and an actor that name the same account', async () => {
      m.derivedSubject.value = 'user-1';
      const { response } = await exchangeWithRealCache(userActor({ sub: 'user-1' }));
      expect(response.status).toBe(200);
    });

    it('takes the never-account fallback for an external actor after an account subject', async () => {
      m.resolveAccountDataContext.mockRejectedValue(new Error('account_data_route_not_found'));
      const { response } = await exchangeWithRealCache(
        userActor({ sub: 'user-2', authrim_subject_issuer: 'https://trusted.example' })
      );
      expect(response.status).toBe(200);
      const users = m.admitGrant.mock.calls.map((call) => (call[1] as { userId: string }).userId);
      expect(users).toEqual(['user-1', 'user-1']);
    });
  });

  describe('an actor token issued before token_use existed (#381)', () => {
    type Core = typeof import('@authrim/ar-lib-core');
    const legacy = (overrides: Record<string, unknown> = {}) => {
      const actor: Record<string, unknown> = userActor(overrides);
      delete actor.token_use;
      return actor;
    };

    it('a client credentials token (client:<client_id>) is not resolved or admitted: same-client exchange succeeds', async () => {
      // The real account resolver: any account lookup of the actor would fail the exchange.
      const core = await vi.importActual<Core>('@authrim/ar-lib-core');
      m.resolveAccountDataContext.mockImplementation(core.resolveAccountDataContext);
      tokens(legacy({ sub: `client:${SERVICE_CLIENT}`, client_id: SERVICE_CLIENT }));
      expect((await exchange(withActor)).status).toBe(200);
      expect(m.resolveAccountDataContext).not.toHaveBeenCalled();
      const users = m.admitGrant.mock.calls.map((call) => (call[1] as { userId: string }).userId);
      expect(users).toEqual(['user-1', 'user-1']);
    });

    it('a token whose client: sub does not match its client_id names no proven principal: still resolved', async () => {
      const core = await vi.importActual<Core>('@authrim/ar-lib-core');
      m.resolveAccountDataContext.mockImplementation(core.resolveAccountDataContext);
      tokens(legacy({ sub: 'client:someone-else', client_id: SERVICE_CLIENT }));
      expect((await exchange(withActor)).status).not.toBe(200);
      expect(m.resolveAccountDataContext).toHaveBeenCalled();
    });

    it('an account-bearing token is still admitted', async () => {
      m.derivedSubject.value = 'user-2';
      tokens(legacy());
      expect((await exchange(withActor)).status).toBe(200);
      const users = m.admitGrant.mock.calls.map((call) => (call[1] as { userId: string }).userId);
      expect(users).toEqual(['user-1', 'user-2', 'user-1', 'user-2']);
    });

    it('an account-bearing token is still refused when its grant was revoked', async () => {
      m.derivedSubject.value = 'user-2';
      tokens(legacy());
      m.admitGrant.mockImplementation(async (_env: unknown, input: { userId: string }) =>
        input.userId === 'user-2'
          ? { outcome: 'deny', reason: 'grant_revoked' }
          : { outcome: 'allow', revokedAfterMs: null }
      );
      await expectError(await exchange(withActor), 400, 'invalid_grant', ACTOR_REVOKED);
    });
  });

  it('does not admit a client principal actor', async () => {
    tokens(userActor({ sub: 'client:actor-app' }));
    expect((await exchange(withActor)).status).toBe(200);
    const users = m.admitGrant.mock.calls.map((call) => (call[1] as { userId: string }).userId);
    expect(users).toEqual(['user-1', 'user-1']);
  });
});

describe('A0 exchange: an ID-JAG subject', () => {
  const externalPayload = (overrides: Record<string, unknown> = {}) => ({
    iss: IDP,
    sub: 'external-user',
    aud: SERVICE_CLIENT,
    scope: 'openid profile',
    exp: Math.floor(Date.now() / 1000) + 300,
    ...overrides,
  });
  const idJagRequest = { requested_token_type: ID_JAG, subject_token_type: ID_TOKEN_TYPE };

  beforeEach(() => {
    resetExchange();
    settingsOverrides['feature-flags'] = { 'feature.enable_id_jag': true };
    settingsOverrides.tokens = {
      'tokens.exchange_allowed_subject_token_types': 'access_token,id_token',
      'tokens.id_jag_allowed_issuers': [IDP, ISSUER],
    };
    m.parseToken.mockReturnValue(externalPayload());
    m.verifyExternalIdJag.mockResolvedValue(externalPayload());
  });

  it('mints with the Tier-2 bound of the subject and admits nothing (M33)', async () => {
    m.tier2BoundMs.mockResolvedValue({ kind: 'bound', ms: 42 });
    expect((await exchange(idJagRequest)).status).toBe(200);
    expect(m.tier2BoundMs).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'default',
      userId: 'external-user',
    });
    expect(mintOptions()).toMatchObject({ grantBoundMs: 42 });
    expect(m.admitGrant).not.toHaveBeenCalled();
  });

  it('mints unmarked when the Tier-2 bound cannot be read', async () => {
    m.tier2BoundMs.mockResolvedValue({ kind: 'unmarked' });
    expect((await exchange(idJagRequest)).status).toBe(200);
    expect(mintOptions()).not.toHaveProperty('grantBoundMs');
  });

  it.each([
    ['the configured family id', { authrim_own: FAMILY }],
    ['the reserved unset value', { authrim_own: 'unset' }],
    ['a grant-bound mark without ownership', { authrim_gb: 1 }],
  ])('refuses (R1) a header carrying %s before the issuer allowlist', async (_label, extra) => {
    m.parseTokenHeader.mockReturnValue({ alg: 'RS256', kid: 'k', ...extra });
    await expectError(
      await exchange(idJagRequest, { AUTHRIM_TOKEN_FAMILY_ID: FAMILY }),
      400,
      'invalid_grant',
      REFUSED
    );
    expect(m.verifyExternalIdJag).not.toHaveBeenCalled();
  });

  it('does not refuse another deployment family id', async () => {
    m.parseTokenHeader.mockReturnValue({ alg: 'RS256', kid: 'k', authrim_own: 'B'.repeat(22) });
    expect((await exchange(idJagRequest, { AUTHRIM_TOKEN_FAMILY_ID: FAMILY })).status).toBe(200);
  });

  describe('own tokens minted for real (M31, M34)', () => {
    type Core = typeof import('@authrim/ar-lib-core');
    let core: Core;
    let key: CryptoKey;
    const own = { AUTHRIM_TOKEN_FAMILY_ID: FAMILY };

    beforeEach(async () => {
      core ??= await vi.importActual<Core>('@authrim/ar-lib-core');
      key ??= (await core.generateKeySet('kid-own')).privateKey;
      // The real unverified readers: the refusal sees the token's own header and payload.
      m.parseTokenHeader.mockImplementation((token: string) => core.parseTokenHeader(token));
      m.parseToken.mockImplementation((token: string) => core.parseToken(token));
    });

    async function exchangeToken(token: string, env: Record<string, unknown> = {}) {
      const context = exchangeContext(
        { ...idJagRequest, subject_token: token },
        { env: { ...(await keyEnv()), AUTHRIM_TOKEN_FAMILY_ID: FAMILY, ...env } }
      );
      return tokenHandler(context);
    }

    it('refuses an own ID token whose aud is the client, by R1 (M31)', async () => {
      const idToken = await core.createIDToken(
        { iss: IDP, sub: 'user-1', aud: SERVICE_CLIENT, nonce: 'n' },
        key,
        'kid-own',
        300,
        'RS256',
        { tokenFamily: own }
      );
      await expectError(await exchangeToken(idToken), 400, 'invalid_grant', REFUSED);
      expect(m.verifyExternalIdJag).not.toHaveBeenCalled();
    });

    it('refuses the signed JWT component of an own SD-JWT ID token, by R1 (M31)', async () => {
      const sdIdToken = await core.createSDJWTIDTokenFromClaims(
        { iss: IDP, sub: 'user-1', aud: SERVICE_CLIENT, email: 'a@example.com' },
        key,
        'kid-own',
        300,
        ['email'],
        'RS256',
        { tokenFamily: own }
      );
      for (const token of [sdIdToken.split('~')[0], sdIdToken]) {
        await expectError(await exchangeToken(token), 400, 'invalid_grant', REFUSED);
      }
      expect(m.verifyExternalIdJag).not.toHaveBeenCalled();
    });

    it.each([
      ['a custom domain', 'https://login.tenant-a.example'],
      ['a subdomain of BASE_DOMAIN', 'https://a.example.com'],
    ])(
      'refuses tenant A tokens at tenant B with A in allowedIssuers, by R1 (M34, %s)',
      async (_label, iss) => {
        settingsOverrides.tokens = {
          'tokens.exchange_allowed_subject_token_types': 'access_token,id_token',
          'tokens.id_jag_allowed_issuers': [iss],
        };
        const access = await core.createAccessToken(
          { iss, sub: 'user-a', aud: SERVICE_CLIENT, scope: 'openid', client_id: 'a-app' },
          key,
          'kid-own',
          300,
          'jti-a',
          { grantBoundMs: 5, tokenFamily: own }
        );
        const idToken = await core.createIDToken(
          { iss, sub: 'user-a', aud: SERVICE_CLIENT, nonce: 'n' },
          key,
          'kid-own',
          300,
          'RS256',
          { tokenFamily: own }
        );
        for (const token of [access.token, idToken]) {
          await expectError(await exchangeToken(token), 400, 'invalid_grant', REFUSED);
        }
        expect(m.verifyExternalIdJag).not.toHaveBeenCalled();
      }
    );
  });

  it('refuses (R2) a markerless token whose issuer is this issuer, even when allowlisted', async () => {
    m.parseToken.mockReturnValue(externalPayload({ iss: ISSUER }));
    await expectError(await exchange(idJagRequest), 400, 'invalid_grant', REFUSED);
    expect(m.verifyExternalIdJag).not.toHaveBeenCalled();
  });
});
