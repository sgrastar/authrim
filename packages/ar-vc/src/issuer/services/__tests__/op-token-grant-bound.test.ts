/**
 * A0 (base-drift item 4, item 6): the credential endpoint's OP token validation.
 * - The ownership header (`authrim_own`) an A0 token endpoint adds is ignored: the administrator
 *   grant token of the golden is accepted with it, as without it.
 * - An end-user grant is admitted against the account's revocation epoch on the verified header
 *   (the credential endpoint enforces the answer once the configuration accepts the grant); an
 *   unmarked one is refused (no end-user wallet token predates the bound). Administrator grants
 *   take no epoch read, and a malformed end-user consent claim is refused before the read.
 * Signature, issuer, audience and the header are real; account, consent and the epoch admission
 * are stand-ins.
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
  core.resolveIssuedTokenAccount.mockResolvedValue({ ok: true, userId: 'user-1' });
  core.resolveTenantMetadataContext.mockResolvedValue({ coreDb: 'core-db' });
  core.findOAuthClientConsentRevocation.mockResolvedValue('consent-state');
  core.isAccessTokenConsentWithdrawn.mockReturnValue(false);
  core.admitGrant.mockResolvedValue({ outcome: 'allow', revokedAfterMs: null });
});

const sign = (claims: Record<string, unknown>, header: Record<string, unknown> = {}) =>
  new SignJWT({ ...claims, jti: 'jti-1', iat: NOW, exp: NOW + 600 })
    .setProtectedHeader({ alg: 'RS256', typ: 'JWT', kid: 'op-key', ...header })
    .sign(privateKey);

const validate = async (token: string) =>
  validateOpAccessToken(env, token, {
    issuer: 'https://op.example.com',
    tenantId: 'default',
    now: NOW * 1000,
  });

const endUser = () => ({
  ...goldenClaims(),
  sub: 'user-1',
  scope: 'identity_credential',
  authrim_grant_purpose: 'end_user_identity_credential',
  authrim_grant_subject_type: 'end_user',
  // What the end user consented to: required with the identity purpose (1C C6).
  authrim_end_user_grant: {
    consent_id: 'consent-1',
    claims_digest: 'a'.repeat(64),
    claims_digest_key_generation: 2,
    policy_revision: 4,
    wallet_instance_key_thumbprint: 'B'.repeat(43),
  },
});

describe('OP token validation, A0', () => {
  it('accepts the administrator golden token carrying the ownership header, with no epoch read', async () => {
    const result = await validate(await sign(goldenClaims(), { authrim_own: 'family-1' }));
    expect(result).toMatchObject({ valid: true, purpose: 'admin_credential' });
    expect(core.admitGrant).not.toHaveBeenCalled();
  });

  it('admits a marked end-user grant against the account with its bound', async () => {
    const token = await sign(
      { ...endUser(), authrim_grant_bound_ms: 9 },
      { authrim_own: 'family-1', authrim_gb: 1 }
    );
    await expect(validate(token)).resolves.toMatchObject({
      valid: true,
      subjectType: 'end_user',
      grantAdmission: 'admitted',
    });
    expect(core.admitGrant).toHaveBeenCalledWith(
      expect.anything(),
      { tenantId: 'default', userId: 'user-1', boundAtMs: 9 },
      expect.anything()
    );
  });

  it('reports a revoked or malformed end-user grant, and an unreadable state', async () => {
    const marked = await sign(
      { ...endUser(), authrim_grant_bound_ms: 9 },
      { authrim_own: 'family-1', authrim_gb: 1 }
    );
    core.admitGrant.mockResolvedValueOnce({ outcome: 'deny', reason: 'grant_revoked' });
    await expect(validate(marked)).resolves.toMatchObject({ grantAdmission: 'refused' });
    core.admitGrant.mockResolvedValueOnce({
      outcome: 'unavailable',
      source: 'authentication_state',
    });
    await expect(validate(marked)).resolves.toMatchObject({ grantAdmission: 'unavailable' });
    const malformed = await sign(
      { ...endUser(), authrim_grant_bound_ms: '9' },
      { authrim_own: 'family-1', authrim_gb: 1 }
    );
    await expect(validate(malformed)).resolves.toMatchObject({ grantAdmission: 'refused' });
  });

  it('refuses an unmarked end-user grant, with no epoch read', async () => {
    const token = await sign(
      { ...endUser(), authrim_grant_bound_ms: 9 },
      { authrim_own: 'family-1' }
    );
    await expect(validate(token)).resolves.toMatchObject({ grantAdmission: 'refused' });
    expect(core.admitGrant).not.toHaveBeenCalled();
  });

  it('refuses a marked end-user grant with a malformed consent claim before any epoch read', async () => {
    const token = await sign(
      {
        ...endUser(),
        authrim_end_user_grant: { ...endUser().authrim_end_user_grant, claims_digest: 'x' },
        authrim_grant_bound_ms: 9,
      },
      { authrim_own: 'family-1', authrim_gb: 1 }
    );
    await expect(validate(token)).resolves.toEqual({
      valid: false,
      error: 'Invalid grant purpose',
    });
    expect(core.admitGrant).not.toHaveBeenCalled();
  });

  it('reports the consent claim and the admission of a marked end-user grant together', async () => {
    const token = await sign(
      { ...endUser(), authrim_grant_bound_ms: 9 },
      { authrim_own: 'family-1', authrim_gb: 1 }
    );
    await expect(validate(token)).resolves.toMatchObject({
      valid: true,
      grantAdmission: 'admitted',
      endUserGrant: { consentId: 'consent-1', walletInstanceKeyThumbprint: 'B'.repeat(43) },
    });
  });

  it('reports nothing for an administrator grant', async () => {
    const result = await validate(await sign(goldenClaims()));
    expect(result).not.toHaveProperty('grantAdmission');
  });
});
