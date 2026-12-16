/**
 * The end-user identity credential's grant evaluation as ar-vc uses it (1C C5, C6): the consent
 * preparation behind the service binding and the credential endpoint's check. The shared
 * evaluation is tested against real databases in ar-lib-core; here the dependencies are faked and
 * the digest keyring is real.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const availability = vi.hoisted(() => ({ endUser: true }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return { ...actual, isEndUserHaipIssuanceAvailable: () => availability.endUser };
});

import {
  computeClaimsDigest,
  loadClaimsDigestKeysFromEnv,
  createSDJWTVCWithSigner,
  type EndUserCredentialGrantDependencies,
  type EndUserCredentialEligibility,
  type EndUserGrantClaim,
} from '@authrim/ar-lib-core';
import { getCredentialConfiguration } from '../../credential-configurations';
import type { Env } from '../../../types';
import { checkEndUserGrant, prepareEndUserCredentialConsent } from '../end-user-grant';

const TENANT = 'tenant-a';
const USER = 'user-1';
const secret = (char: string) => char.repeat(43);
const KEYRING = JSON.stringify({ current: 2, keys: { '1': secret('a'), '2': secret('b') } });
const claims = { given_name: 'Taro', family_name: 'Yamada' };
const included = ['family_name', 'given_name'] as const;

let eligibility: EndUserCredentialEligibility;
let evaluate: ReturnType<typeof vi.fn>;
let alert: ReturnType<typeof vi.fn>;
let deps: EndUserCredentialGrantDependencies;

const envWith = (keyring: string | undefined) =>
  ({ VC_CLAIMS_DIGEST_HMAC_KEYRING: keyring }) as unknown as Env;

beforeEach(() => {
  availability.endUser = true;
  eligibility = {
    eligible: true,
    reason: 'eligible',
    retryable: false,
    claims,
    includedClaims: [...included],
    policyRevision: 3,
    minimumKeyStorage: 'iso_18045_moderate',
    accountLifecycleVersion: 1_700_000_000_000,
    roleDueAt: null,
  };
  evaluate = vi.fn(async () => eligibility);
  alert = vi.fn();
  deps = {
    resolveMetadataAdapter: async () => ({}) as never,
    resolveAccount: async () => ({
      kind: 'resolved',
      accountCoreAdapter: {} as never,
      piiAdapter: {} as never,
    }),
    evaluate: evaluate as unknown as EndUserCredentialGrantDependencies['evaluate'],
    alert: alert as unknown as EndUserCredentialGrantDependencies['alert'],
  };
});

async function grantFor(generation: number, overrides: Partial<EndUserGrantClaim> = {}) {
  const keys = loadClaimsDigestKeysFromEnv({ VC_CLAIMS_DIGEST_HMAC_KEYRING: KEYRING })!;
  const { digest } = await computeClaimsDigest({
    keys,
    tenantId: TENANT,
    claims,
    includedClaims: [...included],
    generation,
  });
  return {
    consentId: 'consent-1',
    claimsDigest: digest,
    claimsDigestKeyGeneration: generation,
    policyRevision: 3,
    walletInstanceKeyThumbprint: 'A'.repeat(43),
    ...overrides,
  } satisfies EndUserGrantClaim;
}

describe('prepareEndUserCredentialConsent', () => {
  const ask = (env: Env = envWith(KEYRING)) =>
    prepareEndUserCredentialConsent(env, { tenantId: TENANT, userId: USER }, deps);

  it('reads nothing while end-user issuance is not available', async () => {
    availability.endUser = false;
    expect(await ask()).toEqual({ available: false });
    expect(evaluate).not.toHaveBeenCalled();
  });

  it('returns the claim values, the digest under the current generation and the record fields', async () => {
    const answer = await ask();
    expect(answer).toMatchObject({
      available: true,
      result: {
        eligible: true,
        claims,
        includedClaims: [...included],
        claimsDigestKeyGeneration: 2,
        policyRevision: 3,
        minimumKeyStorage: 'iso_18045_moderate',
        accountLifecycleVersion: 1_700_000_000_000,
      },
    });
    if (!answer.available) throw new Error('available expected');
    expect(answer.result.claimsDigest).toMatch(/^[0-9a-f]{64}$/u);
    expect(typeof answer.result.reevaluateAt).toBe('number');
  });

  it.each([
    ['not set', undefined],
    ['malformed', '{"current":'],
  ])('a keyring that is %s is a retryable "not now", not a decision', async (_name, keyring) => {
    const answer = await ask(envWith(keyring));
    expect(answer).toEqual({
      available: true,
      result: { eligible: false, reason: 'digest_keyring_unavailable', retryable: true },
    });
  });

  it('answers a refusal as a value (not eligible, not retryable)', async () => {
    eligibility = {
      eligible: false,
      reason: 'role_not_allowed',
      retryable: false,
      roleDueAt: null,
    };
    expect(await ask()).toMatchObject({
      available: true,
      result: { eligible: false, reason: 'role_not_allowed', retryable: false },
    });
  });

  it('an unreadable source is a retryable refusal, never an exception', async () => {
    evaluate.mockRejectedValue(new Error('db down'));
    expect(await ask()).toMatchObject({
      available: true,
      result: { eligible: false, retryable: true },
    });
  });
});

describe('checkEndUserGrant', () => {
  const check = async (grant: EndUserGrantClaim, env: Env = envWith(KEYRING)) =>
    checkEndUserGrant(env, { tenantId: TENANT, userId: USER, grant }, deps);

  it('matches the claims the consent covered, also under an older key generation', async () => {
    expect((await check(await grantFor(2))).kind).toBe('match');
    expect((await check(await grantFor(1))).kind).toBe('match');
  });

  it.each([
    ['a changed value', { ...claims, given_name: 'Jiro' }, [...included]],
    ['a claim added', { ...claims, email: 'a@example.com' }, ['email', ...included]],
    ['a claim removed', { given_name: 'Taro' }, ['given_name']],
  ])('%s is "claims_changed"', async (_name, nowClaims, nowIncluded) => {
    const grant = await grantFor(2);
    eligibility = { ...eligibility, claims: nowClaims, includedClaims: nowIncluded as never };
    expect(await check(grant)).toEqual({
      kind: 'refused',
      description: 'claims_changed',
      reason: 'claims_changed',
    });
  });

  it('a user who no longer qualifies is "not_eligible" with the reason', async () => {
    const grant = await grantFor(2);
    eligibility = {
      eligible: false,
      reason: 'account_not_active',
      retryable: false,
      roleDueAt: null,
    };
    expect(await check(grant)).toEqual({
      kind: 'refused',
      description: 'not_eligible',
      reason: 'account_not_active',
    });
  });

  it('an unreadable source or a missing keyring is "unavailable", never a refusal', async () => {
    const grant = await grantFor(2);
    eligibility = {
      eligible: false,
      reason: 'roles_unavailable',
      retryable: true,
      roleDueAt: null,
    };
    expect(await check(grant)).toEqual({ kind: 'unavailable', reason: 'roles_unavailable' });
    eligibility = {
      ...eligibility,
      eligible: true,
      reason: 'eligible',
      retryable: false,
      claims,
      includedClaims: [...included],
    };
    expect(await check(grant, envWith(undefined))).toEqual({
      kind: 'unavailable',
      reason: 'digest_keyring_unavailable',
    });
    evaluate.mockRejectedValue(new Error('db down'));
    expect((await check(grant)).kind).toBe('unavailable');
  });

  it('a key generation the keyring no longer holds is "unavailable" and alerts, never "changed"', async () => {
    const grant = await grantFor(1, { claimsDigestKeyGeneration: 9 });
    expect(await check(grant)).toEqual({
      kind: 'unavailable',
      reason: 'digest_generation_missing',
    });
    expect(alert).toHaveBeenCalledWith(
      expect.stringContaining('key generation is missing'),
      expect.objectContaining({ tenantId: TENANT, generation: 9 })
    );
  });
});

describe('the identity configuration signs with fewer than four claims', () => {
  it('discloses only the claims that are present (an absent disclosable name is ignored)', async () => {
    const configuration = getCredentialConfiguration('AuthrimIdentityCredential')!;
    const sdjwt = await createSDJWTVCWithSigner(
      { given_name: 'Taro', family_name: 'Yamada' },
      'https://authrim.com',
      async (payload) => `jwt:${JSON.stringify(payload)}`,
      {
        vct: configuration.vct,
        selectiveDisclosureClaims: configuration.selectivelyDisclosableClaims,
        expiresAt: 2_000_000_000,
      }
    );
    expect(sdjwt.disclosures).toHaveLength(2);
    const payload = JSON.parse(sdjwt.issuerJwt.slice('jwt:'.length)) as Record<string, unknown>;
    expect(payload._sd).toHaveLength(2);
    expect(payload).not.toHaveProperty('sub');
    expect(payload).not.toHaveProperty('given_name');
  });
});
