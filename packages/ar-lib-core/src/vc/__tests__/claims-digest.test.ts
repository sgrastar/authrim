import { describe, expect, it } from 'vitest';
import {
  claimsDigestMatches,
  ClaimsDigestGenerationMissingError,
  computeClaimsDigest,
  loadClaimsDigestKeysFromEnv,
} from '../claims-digest';

const secret = (char: string) => char.repeat(43);
const ring = (current: number, generations: Record<string, string>) =>
  JSON.stringify({ current, keys: generations });
const load = (value: string) => {
  const keys = loadClaimsDigestKeysFromEnv({ VC_CLAIMS_DIGEST_HMAC_KEYRING: value });
  if (!keys) throw new Error('keyring expected');
  return keys;
};
const keys1 = load(ring(1, { '1': secret('a') }));
const keys12 = load(ring(2, { '1': secret('a'), '2': secret('b') }));
const keys2Only = load(ring(2, { '2': secret('b') }));

const claims = { given_name: 'Taro', family_name: 'Yamada', email: 'taro@example.test' };
const included = ['given_name', 'family_name'];

describe('claims digest', () => {
  it('loads the keyring: unset is null, invalid throws', () => {
    expect(loadClaimsDigestKeysFromEnv({})).toBeNull();
    expect(loadClaimsDigestKeysFromEnv({ VC_CLAIMS_DIGEST_HMAC_KEYRING: ' ' })).toBeNull();
    expect(() => loadClaimsDigestKeysFromEnv({ VC_CLAIMS_DIGEST_HMAC_KEYRING: 'nope' })).toThrow(
      'vc_claims_digest_hmac_keyring_invalid'
    );
    expect(() =>
      loadClaimsDigestKeysFromEnv({ VC_CLAIMS_DIGEST_HMAC_KEYRING: ring(3, { '1': secret('a') }) })
    ).toThrow('vc_claims_digest_hmac_keyring_invalid');
  });

  it('is deterministic, hex, and defaults to the write generation', async () => {
    const first = await computeClaimsDigest({
      keys: keys12,
      tenantId: 't',
      claims,
      includedClaims: included,
    });
    const second = await computeClaimsDigest({
      keys: keys12,
      tenantId: 't',
      claims,
      includedClaims: included,
    });
    expect(first).toEqual(second);
    expect(first.digest).toMatch(/^[0-9a-f]{64}$/u);
    expect(first.generation).toBe(2);
  });

  it('differs per tenant and per generation', async () => {
    const base = await computeClaimsDigest({
      keys: keys12,
      tenantId: 't1',
      claims,
      includedClaims: included,
    });
    const otherTenant = await computeClaimsDigest({
      keys: keys12,
      tenantId: 't2',
      claims,
      includedClaims: included,
    });
    const gen1 = await computeClaimsDigest({
      keys: keys12,
      tenantId: 't1',
      claims,
      includedClaims: included,
      generation: 1,
    });
    expect(otherTenant.digest).not.toBe(base.digest);
    expect(gen1.digest).not.toBe(base.digest);
    expect(gen1.generation).toBe(1);
  });

  it('ignores the order of includedClaims and claims not included', async () => {
    const a = await computeClaimsDigest({
      keys: keys1,
      tenantId: 't',
      claims,
      includedClaims: ['given_name', 'family_name'],
    });
    const b = await computeClaimsDigest({
      keys: keys1,
      tenantId: 't',
      claims,
      includedClaims: ['family_name', 'given_name'],
    });
    const withExtra = await computeClaimsDigest({
      keys: keys1,
      tenantId: 't',
      claims: { ...claims, birthdate: '1990-01-02' },
      includedClaims: included,
    });
    expect(b.digest).toBe(a.digest);
    expect(withExtra.digest).toBe(a.digest);
  });

  it('changes when an included value changes or vanishes', async () => {
    const base = await computeClaimsDigest({
      keys: keys1,
      tenantId: 't',
      claims,
      includedClaims: included,
    });
    const edited = await computeClaimsDigest({
      keys: keys1,
      tenantId: 't',
      claims: { ...claims, given_name: 'Jiro' },
      includedClaims: included,
    });
    const removed = await computeClaimsDigest({
      keys: keys1,
      tenantId: 't',
      claims: { family_name: 'Yamada' },
      includedClaims: included,
    });
    expect(edited.digest).not.toBe(base.digest);
    expect(removed.digest).not.toBe(base.digest);
  });

  it('matches, detects change, and survives rotation', async () => {
    const stored = await computeClaimsDigest({
      keys: keys1,
      tenantId: 't',
      claims,
      includedClaims: included,
    });
    const check = (
      keys: typeof keys12,
      over: Partial<Parameters<typeof claimsDigestMatches>[0]> = {}
    ) =>
      claimsDigestMatches({
        keys,
        tenantId: 't',
        claims,
        includedClaims: included,
        digest: stored.digest,
        generation: stored.generation,
        ...over,
      });
    expect(await check(keys1)).toBe('match');
    // After rotation the old generation still verifies, though the write key moved on.
    expect(await check(keys12)).toBe('match');
    expect(await check(keys12, { claims: { ...claims, family_name: 'Sato' } })).toBe('changed');
    expect(await check(keys12, { tenantId: 'other' })).toBe('changed');
    expect(await check(keys12, { digest: 'f'.repeat(64) })).toBe('changed');
    expect(await check(keys12, { digest: 'short' })).toBe('changed');
  });

  it('reports a removed generation as generation_missing, never changed', async () => {
    const stored = await computeClaimsDigest({
      keys: keys1,
      tenantId: 't',
      claims,
      includedClaims: included,
    });
    expect(
      await claimsDigestMatches({
        keys: keys2Only,
        tenantId: 't',
        claims,
        includedClaims: included,
        digest: stored.digest,
        generation: 1,
      })
    ).toBe('generation_missing');
    await expect(
      computeClaimsDigest({
        keys: keys2Only,
        tenantId: 't',
        claims,
        includedClaims: included,
        generation: 1,
      })
    ).rejects.toMatchObject({
      message: 'vc_claims_digest_generation_missing',
      generation: 1,
    });
    await expect(
      computeClaimsDigest({
        keys: keys2Only,
        tenantId: 't',
        claims,
        includedClaims: included,
        generation: 1,
      })
    ).rejects.toBeInstanceOf(ClaimsDigestGenerationMissingError);
  });
});
