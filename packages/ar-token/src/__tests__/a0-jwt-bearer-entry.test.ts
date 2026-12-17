/**
 * A0 at the JWT-bearer grant: D16 (an own token is refused before verification, by R1 or R2,
 * also with no trust entry configured), D17's report of self-trust entries, federation, and the
 * Tier-2 decision applied to an external assertion. Own tokens are minted for real (real key,
 * real `createAccessToken` with the token family), only the endpoint's collaborators are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { mocks, resetHarness, callToken, JWT_BEARER_GRANT } from './helpers/mut-grants-harness';
import { createMockContext, parseJsonResponse, type MockEnv } from './helpers/mocks';
import { tokenHandler } from '../token';

type Core = typeof import('@authrim/ar-lib-core');

const OWN = 'https://auth.example.com';
const EXTERNAL = 'https://service.example.com';
const API = 'svc://service-api';
const FAMILY = 'AAAAAAAAAAAAAAAAAAAAAA';
const OTHER_FAMILY = 'BBBBBBBBBBBBBBBBBBBBBB';
const REFUSED = { error: 'invalid_grant', error_description: 'Assertion issuer is not accepted' };

let core: Core;
let privateKey: CryptoKey;

async function ownToken(
  claims: Record<string, unknown>,
  options: { grantBoundMs?: number; family?: string | null } = {}
): Promise<string> {
  const family = options.family === undefined ? FAMILY : options.family;
  const { token } = await core.createAccessToken(
    { iss: OWN, sub: 'user-1', aud: 'some-client', scope: 'openid', client_id: 'c', ...claims },
    privateKey,
    'kid-own',
    300,
    'jti-own',
    {
      ...(options.grantBoundMs !== undefined && { grantBoundMs: options.grantBoundMs }),
      tokenFamily: family === null ? {} : { AUTHRIM_TOKEN_FAMILY_ID: family },
    }
  );
  return token;
}

/** A compact JWS whose header and payload are as given (the signature is never checked here). */
function compact(header: Record<string, unknown>, payload: Record<string, unknown>): string {
  const part = (value: object) =>
    btoa(JSON.stringify(value)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${part(header)}.${part(payload)}.c2ln`;
}

function externalAssertionValid(): void {
  mocks.validateJWTBearerAssertion.mockResolvedValue({
    valid: true,
    claims: {
      iss: EXTERNAL,
      sub: 'service-account',
      aud: `${OWN}/token`,
      scope: 'api:read',
      resource: [API],
    },
  });
}

describe('A0 JWT-bearer entry', () => {
  let env: MockEnv;

  beforeEach(async () => {
    core ??= await vi.importActual<Core>('@authrim/ar-lib-core');
    privateKey ??= (await core.generateKeySet('kid-own')).privateKey;
    env = resetHarness();
    (env as unknown as Record<string, unknown>).AUTHRIM_TOKEN_FAMILY_ID = FAMILY;
    // The real reader of an unverified payload (R2 reads `iss` from it).
    mocks.parseToken.mockImplementation((token: string) => core.parseToken(token));
    externalAssertionValid();
    mocks.parseTrustedIssuers.mockReturnValue(
      new Map([
        [OWN, { issuer: OWN, jwks_uri: `${OWN}/jwks` }],
        [EXTERNAL, { issuer: EXTERNAL, jwks_uri: `${EXTERNAL}/jwks`, default_resource: API }],
      ])
    );
  });

  function request(assertion: string) {
    return callToken(tokenHandler, env, { grant_type: JWT_BEARER_GRANT, assertion });
  }

  async function expectRefused(assertion: string): Promise<void> {
    const result = await request(assertion);
    expect(result.status).toBe(400);
    expect(result.body).toEqual(REFUSED);
    expect(mocks.validateJWTBearerAssertion).not.toHaveBeenCalled();
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
    expect(mocks.tier2BoundMs).not.toHaveBeenCalled();
  }

  describe('D16: own tokens (M30)', () => {
    it('refuses a marked own access token by R1, whatever its issuer (v)', async () => {
      await expectRefused(await ownToken({ iss: 'https://alias.example' }, { grantBoundMs: 5 }));
      expect(mocks.logger.warn).toHaveBeenCalledWith('Own assertion refused', {
        code: 'own_assertion_refused',
        rule: 'R1',
      });
    });

    it('refuses an own token signed while the family id was unset, by R1', async () => {
      await expectRefused(await ownToken({ iss: 'https://alias.example' }, { family: null }));
    });

    it('refuses a markerless token whose issuer is exactly this issuer, by R2 (v)', async () => {
      await expectRefused(compact({ alg: 'RS256', kid: 'kid-own' }, { iss: `${OWN}/`, sub: 'u' }));
      expect(mocks.logger.warn).toHaveBeenCalledWith('Own assertion refused', {
        code: 'own_assertion_refused',
        rule: 'R2',
      });
    });

    it('refuses the admin agent and VCI issuers by R2 (vi, M39 i)', async () => {
      await expectRefused(compact({ alg: 'RS256' }, { iss: `${OWN}/oauth/admin-agent` }));
      await expectRefused(compact({ alg: 'RS256' }, { iss: `${OWN}/vci` }));
    });

    it('refuses with invalid_grant, not the 500 branch, when no trust entry is configured (xi)', async () => {
      mocks.parseTrustedIssuers.mockReturnValue(new Map());
      await expectRefused(await ownToken({}, { grantBoundMs: 5 }));
    });
  });

  describe('D17: self-trust entries (M38)', () => {
    it('reports a trust entry for a known own issuer and removes nothing', async () => {
      const result = await request(compact({ alg: 'RS256' }, { iss: EXTERNAL, sub: 'x' }));
      expect(result.status).toBe(200);
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ code: 'own_issuer_trust_entry_present', issuer: OWN })
      );
      // The entry is still passed to the validator.
      const trusted = mocks.validateJWTBearerAssertion.mock.calls[0][2] as Map<string, unknown>;
      expect([...trusted.keys()]).toEqual([OWN, EXTERNAL]);
    });

    it('accepts a markerless token under a self-entry when R2 misses (c), refuses an exact match (d)', async () => {
      // (c) a former alias: not a known issuer, so not refused; validated as before A0.
      const formerAlias = compact({ alg: 'RS256' }, { iss: 'https://old-alias.example' });
      expect((await request(formerAlias)).status).toBe(200);
      expect(mocks.validateJWTBearerAssertion).toHaveBeenCalledTimes(1);
      // (d)
      mocks.validateJWTBearerAssertion.mockClear();
      mocks.createAccessToken.mockClear();
      mocks.tier2BoundMs.mockClear();
      await expectRefused(compact({ alg: 'RS256' }, { iss: OWN }));
    });

    it('refuses a header-carrying token under the same entry, by R1 (e)', async () => {
      await expectRefused(
        compact({ alg: 'RS256', authrim_own: FAMILY }, { iss: 'https://old-alias.example' })
      );
    });
  });

  describe('federation (M35)', () => {
    it('accepts another deployment family id as an external assertion (Tier 2)', async () => {
      const result = await request(
        compact({ alg: 'RS256', authrim_own: OTHER_FAMILY, authrim_gb: 1 }, { iss: EXTERNAL })
      );
      expect(result.status).toBe(200);
      expect(mocks.tier2BoundMs).toHaveBeenCalledTimes(1);
    });

    it('refuses any family id while this deployment family id is unset', async () => {
      delete (env as unknown as Record<string, unknown>).AUTHRIM_TOKEN_FAMILY_ID;
      await expectRefused(compact({ alg: 'RS256', authrim_own: OTHER_FAMILY }, { iss: EXTERNAL }));
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'Authrim-marked assertion refused: no token family id is configured',
        { code: 'token_family_id_unset' }
      );
    });

    it('says token_family_id_invalid when the configured family id is unusable', async () => {
      (env as unknown as Record<string, unknown>).AUTHRIM_TOKEN_FAMILY_ID = 'not-a-family-id';
      await expectRefused(compact({ alg: 'RS256', authrim_own: OTHER_FAMILY }, { iss: EXTERNAL }));
      expect(mocks.logger.warn).toHaveBeenCalledWith(
        'Authrim-marked assertion refused: no token family id is configured',
        { code: 'token_family_id_invalid' }
      );
    });

    it('logs no family state when the family id is configured', async () => {
      await expectRefused(await ownToken({}, { grantBoundMs: 5 }));
      const codes = mocks.logger.warn.mock.calls.map(
        (call) => (call[1] as { code?: string } | undefined)?.code
      );
      expect(codes).not.toContain('token_family_id_unset');
      expect(codes).not.toContain('token_family_id_invalid');
    });
  });

  describe('external assertions: the Tier-2 decision (M33)', () => {
    it('mints with the Tier-2 bound of the subject and admits nothing', async () => {
      mocks.tier2BoundMs.mockResolvedValue({ kind: 'bound', ms: 1_234 });
      const result = await request(compact({ alg: 'RS256' }, { iss: EXTERNAL }));
      expect(result.status).toBe(200);
      expect(mocks.tier2BoundMs).toHaveBeenCalledWith(expect.anything(), {
        tenantId: 'default',
        userId: 'service-account',
      });
      expect((mocks.createAccessToken.mock.calls[0] as unknown[])[5]).toMatchObject({
        grantBoundMs: 1_234,
        tokenFamily: expect.anything() as unknown,
      });
      expect(mocks.admitGrant).not.toHaveBeenCalled();
    });

    it('mints unmarked, with no 503, when the epoch cannot be read', async () => {
      mocks.tier2BoundMs.mockResolvedValue({ kind: 'unmarked' });
      const result = await request(compact({ alg: 'RS256' }, { iss: EXTERNAL }));
      expect(result.status).toBe(200);
      expect((mocks.createAccessToken.mock.calls[0] as unknown[])[5]).not.toHaveProperty(
        'grantBoundMs'
      );
    });

    it('ignores an unknown protected-header parameter other than the markers (iii)', async () => {
      const result = await request(compact({ alg: 'RS256', x_custom: 1 }, { iss: EXTERNAL }));
      expect(result.status).toBe(200);
      expect(mocks.validateJWTBearerAssertion).toHaveBeenCalledTimes(1);
    });

    it('leaves an assertion that does not parse to the existing validation', async () => {
      mocks.validateJWTBearerAssertion.mockResolvedValue({ valid: false });
      const result = await request('not-a-jwt');
      expect(result.body).toEqual({
        error: 'invalid_grant',
        error_description: 'JWT assertion validation failed',
      });
    });
  });

  /** Calls the endpoint on a context whose host and binding policy are as given. */
  async function requestAt(
    assertion: string,
    options: { url?: string; policy?: { allowedHosts: string[]; allowedIdentifiers: string[] } }
  ) {
    const ctx = createMockContext({
      body: { grant_type: JWT_BEARER_GRANT, assertion },
      env,
      ...(options.url && { url: options.url }),
    });
    if (options.policy) ctx.set('tenantBindingPolicy' as never, options.policy as never);
    const response = await tokenHandler(ctx);
    return { status: response.status, body: await parseJsonResponse(response) };
  }

  describe('D16: own tokens, the source state never consulted (M30 i-iv)', () => {
    it.each([
      ['(i) the own key embedded in the trust entry', 'embedded'],
      ['(ii) the key revoked by an emergency rotation', 'rotated'],
      ['(iii) a JTI-revoked source', 'jti'],
      ['(iv) an epoch-refused source after suspend and activate', 'epoch'],
    ])('refuses %s before any key, revocation or epoch read', async (_label, kind) => {
      const keySet = await core.generateKeySet('kid-own-embedded');
      if (kind === 'embedded') {
        mocks.parseTrustedIssuers.mockReturnValue(
          new Map([[OWN, { issuer: OWN, jwks: { keys: [keySet.publicJWK] } }]])
        );
      }
      if (kind === 'rotated') {
        (env as unknown as Record<string, unknown>).KEY_MANAGER = {
          idFromName: () => {
            throw new Error('key manager must not be read');
          },
        };
      }
      if (kind === 'jti') mocks.verifyToken.mockRejectedValue(new Error('revoked'));
      if (kind === 'epoch')
        mocks.admitGrant.mockResolvedValue({ outcome: 'deny', reason: 'grant_revoked' });
      await expectRefused(await ownToken({}, { grantBoundMs: 5 }));
      expect(mocks.verifyToken).not.toHaveBeenCalled();
      expect(mocks.admitGrant).not.toHaveBeenCalled();
    });
  });

  describe('D16: own issuers and aliases (M30 vii-x)', () => {
    const POLICY = {
      allowedHosts: ['auth.example.com', 'login.customer.example'],
      allowedIdentifiers: ['https://login.customer.example', 'did:web:login.customer.example'],
    };

    it('refuses a markerless token from a reachable alias and from the custom domain by R2 (vii)', async () => {
      for (const iss of ['https://login.customer.example', 'https://login.customer.example/']) {
        const result = await requestAt(compact({ alg: 'RS256' }, { iss }), { policy: POLICY });
        expect(result, iss).toEqual({ status: 400, body: REFUSED });
      }
      // The same, with the request reaching the alias host the policy allows.
      const viaAlias = await requestAt(
        compact({ alg: 'RS256' }, { iss: 'https://login.customer.example' }),
        { url: 'https://login.customer.example/oauth/token', policy: POLICY }
      );
      expect(viaAlias).toEqual({ status: 400, body: REFUSED });
    });

    it('refuses a did:web own identifier by R2 (viii)', async () => {
      const result = await requestAt(
        compact({ alg: 'ES256' }, { iss: 'did:web:auth.example.com' }),
        {}
      );
      expect(result).toEqual({ status: 400, body: REFUSED });
      const custom = await requestAt(
        compact({ alg: 'ES256' }, { iss: 'did:web:login.customer.example' }),
        { policy: POLICY }
      );
      expect(custom).toEqual({ status: 400, body: REFUSED });
    });

    it('refuses a marked custom-domain token by R1 when the custom domain could not be looked up (ix)', async () => {
      // No binding policy: the lookup failed, so R2 does not know the custom issuer; the embedded
      // key would verify it, but R1 refuses first.
      const keySet = await core.generateKeySet('kid-custom');
      mocks.parseTrustedIssuers.mockReturnValue(
        new Map([
          [
            'https://login.customer.example',
            { issuer: 'https://login.customer.example', jwks: { keys: [keySet.publicJWK] } },
          ],
        ])
      );
      await expectRefused(
        await ownToken({ iss: 'https://login.customer.example' }, { grantBoundMs: 5 })
      );
    });

    it('refuses an unexpired marked token from a formerly used alias by R1 (x)', async () => {
      await expectRefused(
        await ownToken({ iss: 'https://old-alias.example.com' }, { grantBoundMs: 5 })
      );
    });
  });

  describe('another tenant of the same deployment (M34)', () => {
    it.each([
      ['a custom domain', 'https://login.tenant-a.example'],
      ['a subdomain of BASE_DOMAIN', 'https://a.example.com'],
    ])('refuses tenant A tokens at tenant B by R1 (issuer on %s)', async (_label, iss) => {
      mocks.parseTrustedIssuers.mockReturnValue(
        new Map([[iss, { issuer: iss, jwks_uri: `${iss}/jwks` }]])
      );
      const access = await ownToken({ iss }, { grantBoundMs: 5 });
      const idToken = await core.createIDToken(
        { iss, sub: 'user-a', aud: 'client-b', nonce: 'n' },
        privateKey,
        'kid-own',
        300,
        'RS256',
        { tokenFamily: { AUTHRIM_TOKEN_FAMILY_ID: FAMILY } }
      );
      for (const token of [access, idToken]) {
        const result = await requestAt(token, { url: 'https://b.example.com/oauth/token' });
        expect(result).toEqual({ status: 400, body: REFUSED });
      }
      expect(mocks.validateJWTBearerAssertion).not.toHaveBeenCalled();
    });
  });

  describe('D17 diagnostic in the log (M38 h, partial)', () => {
    it('names the matching issuer, says the list is incomplete, and removes nothing', async () => {
      mocks.parseTrustedIssuers.mockReturnValue(
        new Map([
          ['https://auth.example.com/vci', { issuer: 'https://auth.example.com/vci' }],
          [EXTERNAL, { issuer: EXTERNAL, jwks_uri: `${EXTERNAL}/jwks`, default_resource: API }],
        ])
      );
      expect((await request(compact({ alg: 'RS256' }, { iss: EXTERNAL }))).status).toBe(200);
      const report = mocks.logger.warn.mock.calls.find(
        (call) =>
          (call[1] as { code?: string } | undefined)?.code === 'own_issuer_trust_entry_present'
      );
      expect(report?.[1]).toMatchObject({ issuer: 'https://auth.example.com/vci' });
      expect(JSON.stringify(report)).toMatch(/only issuer strings known exactly/);
      expect(JSON.stringify(report)).toMatch(/by hand/);
      const trusted = mocks.validateJWTBearerAssertion.mock.calls[0][2] as Map<string, unknown>;
      expect(trusted.has('https://auth.example.com/vci')).toBe(true);
    });
  });

  describe('class T / class S outputs at the entry (M39)', () => {
    it('refuses an SD-JWT VC issuer JWT by R1, alone and in the full ~-joined form (ii)', async () => {
      const ecKeys = (await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' },
        true,
        ['sign', 'verify']
      )) as CryptoKeyPair;
      const vc = await core.createSDJWTVC(
        { given_name: 'A', sub: 'user-1', aud: OWN },
        OWN,
        ecKeys.privateKey,
        'ES256',
        'kid-vc',
        { vct: 'https://example.com/vct', selectiveDisclosureClaims: ['given_name'] },
        { tokenFamily: { AUTHRIM_TOKEN_FAMILY_ID: FAMILY } }
      );
      const { combined, issuerJwt } = vc;
      expect(combined.split('~')[0]).toBe(issuerJwt);
      // R2 would miss: the trust entry names another string for this deployment.
      mocks.parseTrustedIssuers.mockReturnValue(
        new Map([['https://vc.alias.example', { issuer: 'https://vc.alias.example' }]])
      );
      for (const token of [issuerJwt, combined]) {
        mocks.validateJWTBearerAssertion.mockClear();
        const result = await request(token);
        expect(result.body).toEqual(REFUSED);
        expect(mocks.validateJWTBearerAssertion).not.toHaveBeenCalled();
      }
    });

    it.each(['dc+sd-jwt', 'vc+sd-jwt', 'statuslist+jwt', 'kb+jwt'])(
      'passes an external assertion typed %s to the existing validation (viii)',
      async (typ) => {
        mocks.validateJWTBearerAssertion.mockResolvedValue({ valid: false });
        const result = await request(compact({ alg: 'ES256', typ }, { iss: EXTERNAL }));
        expect(result.body).toEqual({
          error: 'invalid_grant',
          error_description: 'JWT assertion validation failed',
        });
        expect(mocks.validateJWTBearerAssertion).toHaveBeenCalledTimes(1);
      }
    );

    it('passes an external SD-JWT with disclosures to the existing validation (viii)', async () => {
      mocks.validateJWTBearerAssertion.mockResolvedValue({ valid: false });
      await request(`${compact({ alg: 'ES256', typ: 'dc+sd-jwt' }, { iss: EXTERNAL })}~WyJhIl0~`);
      expect(mocks.validateJWTBearerAssertion).toHaveBeenCalledTimes(1);
    });
  });
});
