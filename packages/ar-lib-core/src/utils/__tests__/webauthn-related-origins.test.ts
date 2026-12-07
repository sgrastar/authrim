import { describe, expect, it } from 'vitest';
import {
  normalizeWebAuthnRelatedOrigins,
  readWebAuthnRelatedOrigins,
  relatedWebAuthnRpId,
} from '../webauthn-related-origins';

describe('Related Origin Requests configuration', () => {
  it('is off for existing rows and explicitly empty opt-ins', () => {
    for (const value of [undefined, null, '', '[]', []])
      expect(readWebAuthnRelatedOrigins(value)).toEqual([]);
    expect(
      relatedWebAuthnRpId('https://auth.example.com', 'https://app.example.net', undefined)
    ).toBe('app.example.net');
  });
  it('normalizes domain input, HTTPS origins and duplicate callbacks', () => {
    expect(
      normalizeWebAuthnRelatedOrigins([
        'app.example.com',
        'https://app.example.com/',
        'https://app.example.com:8443',
      ])
    ).toEqual(['https://app.example.com', 'https://app.example.com:8443']);
  });
  it.each([
    false,
    {},
    null,
    ['http://example.com'],
    ['https://*.example.com'],
    ['https://u:p@example.com'],
    ['https://example.com/callback'],
    ['https://example.com?x'],
    ['https://example.com#'],
    [''],
    ['javascript:alert(1)'],
  ])('rejects malformed or overbroad input: %j', (value) => {
    expect(() => normalizeWebAuthnRelatedOrigins(value)).toThrow();
  });
  it('uses the common issuer RP ID only for this RP’s explicitly selected origins', () => {
    const origins = ['https://app.example.net'];
    expect(relatedWebAuthnRpId('https://auth.example.com', origins[0], origins)).toBe(
      'auth.example.com'
    );
    expect(() =>
      relatedWebAuthnRpId('https://auth.example.com', 'https://other.example.net', origins)
    ).toThrow();
    expect(() =>
      relatedWebAuthnRpId('https://auth.example.com', 'https://app.example.net:8443', origins)
    ).toThrow();
    expect(() => readWebAuthnRelatedOrigins('{broken')).toThrow();
  });
});
