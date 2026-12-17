/**
 * Phase 1C, C9-C11: the credential endpoint's token validation accepts the access token claims
 * the token endpoint signs for the end user's identity grant, and reports the grant (consent id,
 * keyed digest, key generation, policy revision and the wallet instance key) to the caller.
 *
 * The claims are the golden of ar-token (`end-user-grant-token-claims.json`), written by its
 * chain test (`end-user-grant-chain.test.ts`) from the real stores and the real token endpoint.
 * The signature, the issuer, the audience, the wallet marker and the key binding are real; only
 * the account and consent reads are stubbed. A0: the token endpoint signs this grant marked
 * (`authrim_gb` header, `authrim_grant_bound_ms` claim from the code's bound), so the token here
 * carries both and the account's epoch admission is a stand-in.
 */
import { readFileSync } from 'node:fs';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../../types';

const core = vi.hoisted(() => ({
  resolveIssuedTokenAccount: vi.fn(),
  resolveTenantMetadataContext: vi.fn(),
  findOAuthClientConsentRevocation: vi.fn(),
  isAccessTokenConsentWithdrawn: vi.fn(),
  admitGrant: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    resolveIssuedTokenAccount: core.resolveIssuedTokenAccount,
    resolveTenantMetadataContext: core.resolveTenantMetadataContext,
    findOAuthClientConsentRevocation: core.findOAuthClientConsentRevocation,
    isAccessTokenConsentWithdrawn: core.isAccessTokenConsentWithdrawn,
    // The real decision; only the epoch admission is a stand-in.
    admitPresentedAccessToken: (
      env: Parameters<typeof actual.admitPresentedAccessToken>[0],
      input: Parameters<typeof actual.admitPresentedAccessToken>[1]
    ) => actual.admitPresentedAccessToken(env, input, { admit: core.admitGrant }),
  };
});

import { validateOpAccessToken } from '../op-token-validation';

const GOLDEN = new URL(
  '../../../../../ar-token/src/__tests__/__golden__/end-user-grant-token-claims.json',
  import.meta.url
);
const goldenClaims = (): Record<string, unknown> =>
  JSON.parse(readFileSync(GOLDEN, 'utf8')) as Record<string, unknown>;

const NOW = 1_800_000_000;
let privateKey: CryptoKey;
let keys: JWK[];

const env = {
  KEY_MANAGER: {
    idFromName: (name: string) => name,
    get: () => ({ getAllOIDCPublicKeysRpc: async () => keys }),
  },
} as unknown as Env;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  privateKey = pair.privateKey;
  keys = [{ ...(await exportJWK(pair.publicKey)), kid: 'op-key' }];
});

beforeEach(() => {
  vi.clearAllMocks();
  core.resolveIssuedTokenAccount.mockResolvedValue({ ok: true, userId: 'user-1' });
  core.resolveTenantMetadataContext.mockResolvedValue({ coreDb: 'core-db' });
  core.findOAuthClientConsentRevocation.mockResolvedValue('consent-state');
  core.isAccessTokenConsentWithdrawn.mockReturnValue(false);
  core.admitGrant.mockResolvedValue({ outcome: 'allow', revokedAfterMs: null });
});

/**
 * What createAccessToken adds to the claims: the issue and expiry times, the token id and (A0)
 * the grant bound with its protected-header marker.
 */
const sign = (claims: Record<string, unknown>) =>
  new SignJWT({ ...claims, jti: 'jti-golden', iat: NOW, exp: NOW + 600, authrim_grant_bound_ms: 9 })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'op-key', authrim_gb: 1 })
    .sign(privateKey);

describe('credential endpoint accepts the end user identity grant token (golden)', () => {
  it('validates the claims the token endpoint signs and reports the grant', async () => {
    const claims = goldenClaims();
    const result = await validateOpAccessToken(env, await sign(claims), {
      issuer: claims.iss as string,
      tenantId: 'default',
      now: NOW * 1000,
    });
    expect(result).toEqual({
      valid: true,
      userId: 'user-1',
      tenantId: 'default',
      clientId: 'keyring-wallet',
      jti: 'jti-golden',
      scopes: ['authrim_identity_credential'],
      jkt: 'A'.repeat(43),
      expiresAt: NOW + 600,
      purpose: 'end_user_identity_credential',
      subjectType: 'end_user',
      grantAdmission: 'admitted',
      endUserGrant: {
        consentId: 'consent-1',
        claimsDigest: 'a'.repeat(64),
        claimsDigestKeyGeneration: 2,
        policyRevision: 5,
        walletInstanceKeyThumbprint: 'T'.repeat(43),
      },
    });
    expect(core.admitGrant).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: 'default', userId: 'user-1', boundAtMs: 9 },
      expect.anything()
    );
  });

  it('refuses the identity token without its end-user grant claim', async () => {
    const claims = goldenClaims();
    delete claims.authrim_end_user_grant;
    const result = await validateOpAccessToken(env, await sign(claims), {
      issuer: claims.iss as string,
      tenantId: 'default',
      now: NOW * 1000,
    });
    expect(result.valid).toBe(false);
  });

  it('refuses the end-user grant claim on a token of another purpose', async () => {
    const claims = goldenClaims();
    claims.authrim_grant_purpose = 'admin_credential';
    claims.authrim_grant_subject_type = 'admin_user';
    claims.scope = 'authrim_admin_credential';
    const result = await validateOpAccessToken(env, await sign(claims), {
      issuer: claims.iss as string,
      tenantId: 'default',
      now: NOW * 1000,
    });
    expect(result.valid).toBe(false);
  });

  it('refuses the same claims without the wallet attestation marker', async () => {
    const claims = goldenClaims();
    delete claims.attestation_authenticated;
    const result = await validateOpAccessToken(env, await sign(claims), {
      issuer: claims.iss as string,
      tenantId: 'default',
      now: NOW * 1000,
    });
    expect(result).toEqual({ valid: false, error: 'Not a wallet grant' });
  });
});
