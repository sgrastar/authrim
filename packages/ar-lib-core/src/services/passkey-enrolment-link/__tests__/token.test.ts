import { describe, expect, it } from 'vitest';
import {
  buildEnrolmentLinkUrl,
  enrolmentTokenMatches,
  generateEnrolmentToken,
  hashEnrolmentToken,
  isEnrolmentTokenShape,
  parseEnrolmentFragment,
  tokenHashPrefix,
} from '../token';
import {
  deriveEnrolmentPasskeyId,
  parseEnrolmentLinkValue,
  serializeEnrolmentLinkValue,
} from '../row';
import type { EnrolmentLinkValue } from '../types';

describe('enrolment token', () => {
  it('is 32 random bytes in base64url without padding', () => {
    const tokens = new Set(Array.from({ length: 50 }, () => generateEnrolmentToken()));
    expect(tokens.size).toBe(50);
    for (const token of tokens) {
      expect(token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
      expect(isEnrolmentTokenShape(token)).toBe(true);
    }
  });

  it('is stored as its lowercase hex SHA-256', async () => {
    // SHA-256("abc")
    expect(await hashEnrolmentToken('abc')).toBe(
      'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'
    );
  });

  it('matches only the token that produced the hash', async () => {
    const token = generateEnrolmentToken();
    const hash = await hashEnrolmentToken(token);
    expect(await enrolmentTokenMatches(hash, token)).toBe(true);
    expect(await enrolmentTokenMatches(hash, generateEnrolmentToken())).toBe(false);
    expect(await enrolmentTokenMatches(hash, '')).toBe(false);
    expect(await enrolmentTokenMatches(hash, `${token}x`)).toBe(false);
  });

  it('never matches a stored hash of the wrong length or form', async () => {
    const token = generateEnrolmentToken();
    const hash = await hashEnrolmentToken(token);
    expect(await enrolmentTokenMatches(hash.slice(0, 63), token)).toBe(false);
    expect(await enrolmentTokenMatches(`${hash}0`, token)).toBe(false);
    expect(await enrolmentTokenMatches('', token)).toBe(false);
    expect(await enrolmentTokenMatches(hash.toUpperCase(), token)).toBe(false);
    expect(await enrolmentTokenMatches(undefined as unknown as string, token)).toBe(false);
  });

  it('exposes only an 8-character prefix of the hash', async () => {
    const hash = await hashEnrolmentToken('abc');
    expect(tokenHashPrefix(hash)).toBe('ba7816bf');
    expect(() => tokenHashPrefix('not-a-hash')).toThrow('enrolment_token_hash_invalid');
  });
});

describe('enrolment link URL', () => {
  const token = 'A'.repeat(43);

  it('carries the user id and the token in the fragment and round-trips', () => {
    const url = buildEnrolmentLinkUrl('https://login.example.test', 'user/1 &=#', token);
    expect(url).toBe(
      `https://login.example.test/enroll/passkey#u=${encodeURIComponent('user/1 &=#')}&t=${token}`
    );
    expect(parseEnrolmentFragment(new URL(url).hash)).toEqual({ userId: 'user/1 &=#', token });
  });

  it('accepts an origin with a trailing slash and refuses anything that is not an origin', () => {
    expect(buildEnrolmentLinkUrl('https://login.example.test/', 'u', token)).toMatch(
      /^https:\/\/login\.example\.test\/enroll\/passkey#/u
    );
    for (const origin of [
      'https://login.example.test/path',
      'https://login.example.test?x=1',
      'javascript:alert(1)',
      'ftp://login.example.test',
      'https://user:pass@login.example.test',
      'not a url',
    ])
      expect(() => buildEnrolmentLinkUrl(origin, 'u', token)).toThrow(
        'enrolment_login_origin_invalid'
      );
    expect(() => buildEnrolmentLinkUrl('https://a.test', '', token)).toThrow(
      'enrolment_user_id_invalid'
    );
    expect(() => buildEnrolmentLinkUrl('https://a.test', 'u', 'short')).toThrow(
      'enrolment_token_invalid'
    );
  });

  it.each([
    ['empty', ''],
    ['only the user', `u=a`],
    ['a third parameter', `u=a&t=${token}&x=1`],
    ['a repeated parameter', `u=a&u=b`],
    ['an unknown parameter', `u=a&x=${token}`],
    ['a parameter without a name', `=a&t=${token}`],
    ['a parameter without a value separator', `u&t=${token}`],
    ['a malformed escape', `u=%E0%A4%A&t=${token}`],
    ['a control character in the user id', `u=a%0Ab&t=${token}`],
    ['an empty user id', `u=&t=${token}`],
    ['a short token', `u=a&t=${'A'.repeat(42)}`],
    ['a long token', `u=a&t=${'A'.repeat(44)}`],
    ['a padded token', `u=a&t=${'A'.repeat(42)}=`],
    ['a token outside base64url', `u=a&t=${'A'.repeat(42)}+`],
    ['an oversized fragment', `u=${'a'.repeat(3000)}&t=${token}`],
  ])('refuses a fragment with %s', (_label, fragment) => {
    expect(parseEnrolmentFragment(`#${fragment}`)).toBeNull();
  });

  it('reads a fragment with or without the leading #', () => {
    expect(parseEnrolmentFragment(`t=${token}&u=x`)).toEqual({ userId: 'x', token });
    expect(parseEnrolmentFragment(`#u=x&t=${token}`)).toEqual({ userId: 'x', token });
  });
});

describe('enrolment link value', () => {
  const value: EnrolmentLinkValue = {
    v: 1,
    tokenSha256: 'a'.repeat(64),
    accountId: 'account-1',
    issuedBy: 'admin-1',
    issuedAtMs: 1,
    issuerEnvironmentId: 'env-1',
    allowAdditional: false,
    loginOrigin: 'https://login.example.test',
    rpId: 'example.test',
    accountMetadataAtIssue: null,
    lifecycleStateAtIssue: 'active',
    revokedAfterMsAtIssue: null,
  };

  it('round-trips through value_json', () => {
    expect(parseEnrolmentLinkValue(serializeEnrolmentLinkValue(value))).toEqual(value);
    const withReason = { ...value, reasonHash: 'b'.repeat(64) };
    expect(parseEnrolmentLinkValue(serializeEnrolmentLinkValue(withReason))).toEqual(withReason);
  });

  it.each([
    ['another version', { v: 2 }],
    ['an unknown field', { extra: true }],
    ['an uppercase hash', { tokenSha256: 'A'.repeat(64) }],
    ['a short hash', { tokenSha256: 'a'.repeat(63) }],
    ['a string flag', { allowAdditional: 'false' }],
    ['a fractional time', { issuedAtMs: 1.5 }],
    ['a missing account', { accountId: undefined }],
    ['metadata that is not text', { accountMetadataAtIssue: {} }],
  ])('treats %s as no usable link', (_label, change) => {
    expect(parseEnrolmentLinkValue(JSON.stringify({ ...value, ...change }))).toBeNull();
  });

  it('treats text that is not a JSON object as no usable link', () => {
    for (const text of [null, '', 'not json', '[]', '1', 'null'])
      expect(parseEnrolmentLinkValue(text)).toBeNull();
  });
});

describe('deriveEnrolmentPasskeyId', () => {
  it('is enrol- and 32 hex characters of SHA-256(tenant, user, operation)', async () => {
    const expected = await hashEnrolmentToken('tenant-1\nuser-1\nop-1');
    expect(await deriveEnrolmentPasskeyId('tenant-1', 'user-1', 'op-1')).toBe(
      `enrol-${expected.slice(0, 32)}`
    );
    expect(await deriveEnrolmentPasskeyId('tenant-1', 'user-1', 'op-2')).not.toBe(
      await deriveEnrolmentPasskeyId('tenant-1', 'user-1', 'op-1')
    );
  });
});
