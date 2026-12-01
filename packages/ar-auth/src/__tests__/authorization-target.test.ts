import { describe, expect, it } from 'vitest';
import { resolveAuthorizationTarget } from '../authorization-target';

describe('authorization grant target', () => {
  it.each([
    [undefined, undefined, undefined],
    ['https://issuer.example', undefined, 'https://issuer.example'],
    [['https://issuer.example', 'https://issuer.example'], undefined, 'https://issuer.example'],
    [undefined, 'service-api', 'service-api'],
  ])('resolves %j and %j', (resource, audience, expected) => {
    expect(resolveAuthorizationTarget({}, resource, audience)).toEqual({
      ok: true,
      resource: expected,
    });
  });
  it.each([
    null,
    42,
    '',
    [],
    ['https://one.example', 'https://two.example'],
    'relative',
    'https://one.example#',
  ])('refuses malformed or unsupported resources: %j', (resource) => {
    expect(resolveAuthorizationTarget({}, resource, undefined).ok).toBe(false);
  });
  it('enforces configured resource restrictions', () => {
    expect(
      resolveAuthorizationTarget(
        { allowed_token_exchange_resources: ['https://allowed.example'] },
        'https://denied.example',
        undefined
      ).ok
    ).toBe(false);
  });
});
