/**
 * Phase 1B, B0: the credential endpoint's token validation accepts the access token claims the
 * token endpoint signs for an administrator wallet grant.
 *
 * The claims are the golden of ar-token (`admin-grant-token-claims.json`), read from there on
 * purpose: this test is the consumer end of that artifact. The signature, the issuer, the
 * audience, the wallet marker and the key binding are real; only the account and consent reads are
 * stubbed. B5 added the two grant claims to the golden; the token of before them (the same golden
 * without those claims) is still accepted, and reported without a grant.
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
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    resolveIssuedTokenAccount: core.resolveIssuedTokenAccount,
    resolveTenantMetadataContext: core.resolveTenantMetadataContext,
    findOAuthClientConsentRevocation: core.findOAuthClientConsentRevocation,
    isAccessTokenConsentWithdrawn: core.isAccessTokenConsentWithdrawn,
  };
});

import { validateOpAccessToken } from '../op-token-validation';

const GOLDEN = new URL(
  '../../../../../ar-token/src/__tests__/__golden__/admin-grant-token-claims.json',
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
  core.resolveIssuedTokenAccount.mockResolvedValue({ ok: true, userId: 'admin-1' });
  core.resolveTenantMetadataContext.mockResolvedValue({ coreDb: 'core-db' });
  core.findOAuthClientConsentRevocation.mockResolvedValue('consent-state');
  core.isAccessTokenConsentWithdrawn.mockReturnValue(false);
});

/** What createAccessToken adds to the claims: the issue and expiry times and the token id. */
const sign = (claims: Record<string, unknown>) =>
  new SignJWT({ ...claims, jti: 'jti-golden', iat: NOW, exp: NOW + 600 })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'op-key' })
    .sign(privateKey);

describe('credential endpoint accepts the administrator wallet grant token (golden)', () => {
  it('validates the claims the token endpoint signs today', async () => {
    const claims = goldenClaims();
    const result = await validateOpAccessToken(env, await sign(claims), {
      issuer: claims.iss as string,
      tenantId: 'default',
      now: NOW * 1000,
    });
    expect(result).toEqual({
      valid: true,
      userId: 'admin-1',
      tenantId: 'default',
      clientId: 'keyring-wallet',
      jti: 'jti-golden',
      scopes: ['authrim_admin_credential'],
      jkt: 'A'.repeat(43),
      expiresAt: NOW + 600,
      purpose: 'admin_credential',
      subjectType: 'admin_user',
    });
  });

  it('still validates the token of before the grant claims existed, and reports no grant', async () => {
    const claims = goldenClaims();
    delete claims.authrim_grant_purpose;
    delete claims.authrim_grant_subject_type;
    const result = await validateOpAccessToken(env, await sign(claims), {
      issuer: claims.iss as string,
      tenantId: 'default',
      now: NOW * 1000,
    });
    expect(result).toEqual({
      valid: true,
      userId: 'admin-1',
      tenantId: 'default',
      clientId: 'keyring-wallet',
      jti: 'jti-golden',
      scopes: ['authrim_admin_credential'],
      jkt: 'A'.repeat(43),
      expiresAt: NOW + 600,
    });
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
