/**
 * A0 (§4.1 (a), §4.3): consumer-side admission of a presented access token. Real signing and
 * verification, so the header the decision reads is the one the verifier parsed.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { SignJWT, generateKeyPair } from 'jose';
import type { Env } from '../../../types/env';
import { createAccessToken, verifiedProtectedHeader, verifyToken } from '../../../utils/jwt';
import { admitPresentedAccessToken, type PresentedGrantDeps } from '../presented-grant';

const ISSUER = 'https://issuer.example.com';
const T = 'tenant-a';
let privateKey: CryptoKey;
let publicKey: CryptoKey;

beforeAll(async () => {
  ({ privateKey, publicKey } = await generateKeyPair('RS256'));
});

const base = { iss: ISSUER, aud: ISSUER, sub: 'user-a', client_id: 'app', scope: 'openid' };

async function verified(token: string) {
  const payload = await verifyToken(token, publicKey, ISSUER, { audience: ISSUER });
  return { header: verifiedProtectedHeader(payload), payload };
}

async function marked(claims: Record<string, unknown> = {}, bound = 5_000) {
  const { token } = await createAccessToken(
    { ...base, ...claims },
    privateKey,
    'k',
    600,
    undefined,
    {
      grantBoundMs: bound,
    }
  );
  return verified(token);
}

async function unmarked(claims: Record<string, unknown> = {}) {
  const { token } = await createAccessToken({ ...base, ...claims }, privateKey, 'k', 600);
  return verified(token);
}

function deps(answer: 'allow' | 'deny' | 'unavailable' = 'allow') {
  const admit = vi.fn(async () =>
    answer === 'allow'
      ? ({ outcome: 'allow', revokedAfterMs: 1 } as const)
      : answer === 'deny'
        ? ({ outcome: 'deny', reason: 'grant_revoked' } as const)
        : ({ outcome: 'unavailable', source: 'authentication_state' } as const)
  );
  const externalSubjectAccount = vi.fn(async () => 'account' as const);
  return { admit, externalSubjectAccount } satisfies PresentedGrantDeps;
}

const env = {} as Env;

describe('a Worker without the authentication-state binding', () => {
  it('reports a marked account token as unavailable for a missing binding, without a read', async () => {
    const result = await admitPresentedAccessToken({} as Env, {
      tenantId: T,
      ...(await marked()),
      account: { kind: 'user', userId: 'user-a' },
    });
    expect(result).toEqual({ outcome: 'unavailable', cause: 'binding_missing' });
  });

  it('leaves an unmarked token alone (no binding needed)', async () => {
    await expect(
      admitPresentedAccessToken({} as Env, {
        tenantId: T,
        ...(await unmarked()),
        account: { kind: 'user', userId: 'user-a' },
      })
    ).resolves.toEqual({ outcome: 'allow', admitted: false });
  });
});

describe('verifiedProtectedHeader', () => {
  it('returns the header verifyToken parsed, hidden from spreads and JSON', async () => {
    const { header, payload } = await marked();
    expect(header).toMatchObject({ alg: 'RS256', kid: 'k', authrim_gb: 1 });
    expect(Object.keys(payload)).not.toContain('authrim_gb');
    expect(JSON.stringify(payload)).not.toContain('authrim_gb');
    expect(verifiedProtectedHeader({ ...payload })).toBeUndefined();
    expect(verifiedProtectedHeader(undefined)).toBeUndefined();
  });
});

describe('admitPresentedAccessToken', () => {
  it('admits a marked account token with its own bound against the resolved account', async () => {
    const d = deps();
    const token = await marked({}, 1);
    await expect(
      admitPresentedAccessToken(
        env,
        { tenantId: T, ...token, account: { kind: 'user', userId: 'acct-1' } },
        d
      )
    ).resolves.toEqual({ outcome: 'allow', admitted: true });
    expect(d.admit).toHaveBeenCalledWith(
      env,
      { tenantId: T, userId: 'acct-1', boundAtMs: 1 },
      expect.anything()
    );
  });

  it('maps a refusal and an unreadable state', async () => {
    const token = await marked();
    await expect(
      admitPresentedAccessToken(
        env,
        { tenantId: T, ...token, account: { kind: 'user', userId: 'u' } },
        deps('deny')
      )
    ).resolves.toEqual({ outcome: 'deny', reason: 'grant_revoked' });
    await expect(
      admitPresentedAccessToken(
        env,
        { tenantId: T, ...token, account: { kind: 'user', userId: 'u' } },
        deps('unavailable')
      )
    ).resolves.toEqual({ outcome: 'unavailable', cause: 'read_failed' });
  });

  it.each([
    ['no claim', {}],
    ['a numeric string', { authrim_grant_bound_ms: '1700000000000' }],
    ['null', { authrim_grant_bound_ms: null }],
    ['an object', { authrim_grant_bound_ms: {} }],
    ['a number', { authrim_grant_bound_ms: 1 }],
    ['-1', { authrim_grant_bound_ms: -1 }],
    ['1.5', { authrim_grant_bound_ms: 1.5 }],
  ])('takes no read for an unmarked token whose claim is %s', async (_label, claims) => {
    const d = deps('deny');
    const token = await unmarked(claims);
    await expect(
      admitPresentedAccessToken(
        env,
        { tenantId: T, ...token, account: { kind: 'user', userId: 'u' } },
        d
      )
    ).resolves.toEqual({ outcome: 'allow', admitted: false });
    expect(d.admit).not.toHaveBeenCalled();
  });

  it('takes no read for a pre-A0 header without any marker', async () => {
    const d = deps('deny');
    const token = await new SignJWT({ ...base, token_use: 'access', jti: 'j', iat: 1, exp: 9e9 })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'k' })
      .sign(privateKey);
    await expect(
      admitPresentedAccessToken(
        env,
        { tenantId: T, ...(await verified(token)), account: { kind: 'user', userId: 'u' } },
        d
      )
    ).resolves.toEqual({ outcome: 'allow', admitted: false });
    expect(d.admit).not.toHaveBeenCalled();
  });

  it('refuses a marked token with a malformed bound without a read', async () => {
    const d = deps();
    const token = await new SignJWT({
      ...base,
      token_use: 'access',
      jti: 'j',
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 600,
      authrim_grant_bound_ms: '5',
    })
      .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'k', authrim_gb: 1 })
      .sign(privateKey);
    await expect(
      admitPresentedAccessToken(
        env,
        { tenantId: T, ...(await verified(token)), account: { kind: 'user', userId: 'u' } },
        d
      )
    ).resolves.toEqual({ outcome: 'deny', reason: 'grant_bound_malformed' });
    expect(d.admit).not.toHaveBeenCalled();
  });

  it.each([
    ['client credentials', { sub: 'client:app' }],
    ['an admin machine', { sub: 'machine:m-1', actor_type: 'machine', actor_id: 'm-1' }],
    [
      'a non-user elevation',
      { authrim_elevation: { target_subject_type: 'artifact', target_subject_id: 'a' } },
    ],
  ])('takes no read for %s', async (_label, claims) => {
    const d = deps('deny');
    const token = await marked(claims);
    await expect(
      admitPresentedAccessToken(
        env,
        { tenantId: T, ...token, account: { kind: 'user', userId: 'u' } },
        d
      )
    ).resolves.toEqual({ outcome: 'allow', admitted: false });
    expect(d.admit).not.toHaveBeenCalled();
  });

  it('treats a payload without a verified header as unmarked (a verifier test double)', async () => {
    const d = deps('deny');
    const { payload } = await marked();
    await expect(
      admitPresentedAccessToken(
        env,
        { tenantId: T, header: undefined, payload, account: { kind: 'user', userId: 'u' } },
        d
      )
    ).resolves.toEqual({ outcome: 'allow', admitted: false });
  });

  it('refuses a marked account token that names no account', async () => {
    const token = await marked();
    await expect(
      admitPresentedAccessToken(
        env,
        { tenantId: T, ...token, account: { kind: 'unresolved' } },
        deps()
      )
    ).resolves.toEqual({ outcome: 'deny', reason: 'subject_invalid' });
  });

  describe('an externally asserted subject', () => {
    const external = { authrim_subject_issuer: 'https://idp.example', sub: 'ext-1' };

    it('without an account route: no epoch read, allowed without admission', async () => {
      const d = deps('deny');
      d.externalSubjectAccount.mockResolvedValue('no_account' as never);
      await expect(
        admitPresentedAccessToken(
          env,
          { tenantId: T, ...(await marked(external)), account: { kind: 'user', userId: 'ext-1' } },
          d
        )
      ).resolves.toEqual({ outcome: 'allow', admitted: false });
      expect(d.admit).not.toHaveBeenCalled();
    });

    it('the default route check reads Core only, never the authentication state', async () => {
      const getAccountStateRpc = vi.fn();
      const routeEnv = {
        SESSION_REVOCATION_STORE: {
          idFromName: () => 'id',
          get: () => ({ getAccountStateRpc }),
        },
        RUNTIME_DATA_PORTS: { resolveAccountCoreForLifecycleGate: vi.fn(async () => 'not_found') },
      } as unknown as Env;
      await expect(
        admitPresentedAccessToken(routeEnv, {
          tenantId: T,
          ...(await marked(external)),
          account: { kind: 'user', userId: 'ext-1' },
        })
      ).resolves.toEqual({ outcome: 'allow', admitted: false });
      expect(getAccountStateRpc).not.toHaveBeenCalled();
    });

    it('with an account route: admitted like any account; a failed route read: unavailable', async () => {
      const token = await marked(external);
      const current = deps('deny');
      await expect(
        admitPresentedAccessToken(
          env,
          { tenantId: T, ...token, account: { kind: 'user', userId: 'ext-1' } },
          current
        )
      ).resolves.toEqual({ outcome: 'deny', reason: 'grant_revoked' });
      expect(current.admit).toHaveBeenCalledWith(
        env,
        { tenantId: T, userId: 'ext-1', boundAtMs: 5_000 },
        current
      );
      const failing = deps();
      failing.externalSubjectAccount.mockRejectedValue(new Error('d1 down'));
      await expect(
        admitPresentedAccessToken(
          env,
          { tenantId: T, ...token, account: { kind: 'user', userId: 'ext-1' } },
          failing
        )
      ).resolves.toEqual({ outcome: 'unavailable', cause: 'read_failed' });
    });

    it('the caller already knows it was never an account', async () => {
      const d = deps('deny');
      await expect(
        admitPresentedAccessToken(
          env,
          { tenantId: T, ...(await marked(external)), account: { kind: 'never_account' } },
          d
        )
      ).resolves.toEqual({ outcome: 'allow', admitted: false });
      expect(d.externalSubjectAccount).not.toHaveBeenCalled();
    });
  });
});
