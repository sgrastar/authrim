/**
 * OIDC claims request parsing / evaluation — exact-output pinning tests (mutation-testing driven).
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ADDRESS_CLAIMS,
  DEFAULT_ASC_ALLOWED_TRANSFORMED_CLAIMS,
  EDUPERSON_ASSURANCE_CLAIM,
  EMAIL_CLAIMS,
  OIDC_STANDARD_CLAIM_SCOPE,
  PHONE_CLAIMS,
  PREDEFINED_TRANSFORMED_CLAIMS,
  PROFILE_CLAIMS,
  VERIFIED_CLAIMS_CLAIM,
  buildStandardUserClaims,
  canReleaseClaim,
  claimsRequestRestrictsSub,
  evaluateClaimsForTarget,
  hasSAORulesForTarget,
  parseClaimsRequest,
  standardUserAttributeNames,
  withStandardUserAttributeNames,
} from '../oidc-claims';
import type { ParsedClaimsRequest, SAORule } from '../oidc-claims';

afterEach(() => {
  vi.useRealTimers();
});

const bad = (description: string) => ({
  ok: false,
  error: 'invalid_request',
  error_description: description,
});
const parse = (value: unknown) => parseClaimsRequest(JSON.stringify(value));
const request = (partial: Partial<ParsedClaimsRequest> = {}): ParsedClaimsRequest => ({
  userinfo: {},
  id_token: {},
  ...partial,
});

describe('constants', () => {
  it('pins claim groups and scope mapping', () => {
    expect(VERIFIED_CLAIMS_CLAIM).toBe('verified_claims');
    expect(EDUPERSON_ASSURANCE_CLAIM).toBe('eduperson_assurance');
    expect([...PROFILE_CLAIMS]).toEqual([
      'name',
      'family_name',
      'given_name',
      'middle_name',
      'nickname',
      'preferred_username',
      'profile',
      'picture',
      'website',
      'gender',
      'birthdate',
      'zoneinfo',
      'locale',
      'updated_at',
    ]);
    expect([...EMAIL_CLAIMS]).toEqual(['email', 'email_verified']);
    expect([...PHONE_CLAIMS]).toEqual(['phone_number', 'phone_number_verified']);
    expect([...ADDRESS_CLAIMS]).toEqual(['address']);
    expect(OIDC_STANDARD_CLAIM_SCOPE).toEqual({
      ...Object.fromEntries(PROFILE_CLAIMS.map((c) => [c, 'profile'])),
      email: 'email',
      email_verified: 'email',
      phone_number: 'phone',
      phone_number_verified: 'phone',
      address: 'address',
      eduperson_assurance: 'eduperson_assurance',
    });
    expect(DEFAULT_ASC_ALLOWED_TRANSFORMED_CLAIMS).toEqual([
      'age_over_13',
      'age_over_18',
      'age_over_20',
      'email_domain',
      'phone_country_code',
      'address_country',
    ]);
    expect(PREDEFINED_TRANSFORMED_CLAIMS.age_over_18).toEqual({
      claim: 'birthdate',
      fn: ['years_ago', ['gte', 18]],
    });
  });
});

describe('claimsRequestRestrictsSub', () => {
  it('is true for value / values constraints on sub only', () => {
    expect(claimsRequestRestrictsSub(undefined, 'userinfo')).toBe(false);
    expect(claimsRequestRestrictsSub(request(), 'userinfo')).toBe(false);
    expect(claimsRequestRestrictsSub(request({ userinfo: { sub: null } }), 'userinfo')).toBe(false);
    expect(claimsRequestRestrictsSub(request({ userinfo: { sub: {} } }), 'userinfo')).toBe(false);
    expect(
      claimsRequestRestrictsSub(request({ userinfo: { sub: { value: 'x' } } }), 'userinfo')
    ).toBe(true);
    expect(
      claimsRequestRestrictsSub(request({ userinfo: { sub: { values: ['x'] } } }), 'userinfo')
    ).toBe(true);
    // other target
    expect(
      claimsRequestRestrictsSub(request({ userinfo: { sub: { value: 'x' } } }), 'id_token')
    ).toBe(false);
  });

  it('is true for SAO rules on /sub (and below) of the same target', () => {
    const rule = (loc: string): SAORule => ({ loc, else: 'omit' });
    const withRule = (loc: string, target: 'userinfo' | 'id_token' = 'userinfo') =>
      request({ _asc: { sao: { [target]: [rule(loc)] } } });
    expect(claimsRequestRestrictsSub(withRule('/sub'), 'userinfo')).toBe(true);
    expect(claimsRequestRestrictsSub(withRule('/sub/x'), 'userinfo')).toBe(true);
    expect(claimsRequestRestrictsSub(withRule('/subject'), 'userinfo')).toBe(false);
    expect(claimsRequestRestrictsSub(withRule('/email'), 'userinfo')).toBe(false);
    expect(claimsRequestRestrictsSub(withRule('/sub', 'id_token'), 'userinfo')).toBe(false);
  });
});

describe('parseClaimsRequest', () => {
  it('accepts an empty parameter', () => {
    expect(parseClaimsRequest(undefined)).toEqual({ ok: true, claims: {}, request: undefined });
    expect(parseClaimsRequest('')).toEqual({ ok: true, claims: {}, request: undefined });
  });

  it('rejects invalid JSON and non-objects', () => {
    expect(parseClaimsRequest('{nope')).toEqual(bad('claims parameter must be valid JSON'));
    for (const value of ['[]', '"str"', '5', 'null']) {
      expect(parseClaimsRequest(value)).toEqual(bad('claims parameter must be a JSON object'));
    }
  });

  it('returns empty sections when none are present and ignores unknown members', () => {
    expect(parse({ extension: 1 })).toEqual({
      ok: true,
      claims: {},
      request: { userinfo: {}, id_token: {} },
    });
  });

  it('keeps null and object claim requests', () => {
    expect(
      parse({
        userinfo: { email: null, name: { essential: true } },
        id_token: { acr: { values: ['a'] } },
      })
    ).toEqual({
      ok: true,
      claims: {},
      request: {
        userinfo: { email: null, name: { essential: true } },
        id_token: { acr: { values: ['a'] } },
      },
    });
  });

  it('validates the userinfo / id_token sections', () => {
    expect(parse({ userinfo: [] })).toEqual(bad('claims.userinfo must be an object'));
    expect(parse({ userinfo: 'x' })).toEqual(bad('claims.userinfo must be an object'));
    expect(parse({ id_token: [] })).toEqual(bad('claims.id_token must be an object'));
    expect(parse({ id_token: null })).toEqual(bad('claims.id_token must be an object'));
    expect(parse({ userinfo: { name: 'x' } })).toEqual(
      bad('claims.userinfo.name must be null or an object')
    );
    expect(parse({ id_token: { name: [] } })).toEqual(
      bad('claims.id_token.name must be null or an object')
    );
    expect(parse({ userinfo: { name: { values: 'a' } } })).toEqual(
      bad('claims.userinfo.name.values must be an array')
    );
    expect(parse({ id_token: { acr: { values: {} } } })).toEqual(
      bad('claims.id_token.acr.values must be an array')
    );
  });

  it('validates _asc', () => {
    expect(parse({ _asc: [] })).toEqual(bad('claims._asc must be an object'));
    expect(parse({ _asc: 'x' })).toEqual(bad('claims._asc must be an object'));
    expect(parse({ _asc: { transformed_claims: [] } })).toEqual(
      bad('claims._asc.transformed_claims must be an object')
    );
    expect(parse({ _asc: { sao: [] } })).toEqual(bad('claims._asc.sao must be an object'));
    expect(parse({ _asc: { sao: { userinfo: {} } } })).toEqual(
      bad('claims._asc.sao.userinfo must be an array')
    );
    expect(parse({ _asc: { sao: { id_token: 'x' } } })).toEqual(
      bad('claims._asc.sao.id_token must be an array')
    );
  });

  it('keeps transformed_claims and normalizes sao rules', () => {
    const result = parse({
      _asc: {
        transformed_claims: { a: 1 },
        sao: {
          userinfo: [{ loc: '/email', else: 'omit' }],
          id_token: [
            { loc: '/age', method: 'simple', value: 18, else: 'omit', what: ['/age', '/x'] },
            { loc: '/c', method: 'simple', values: ['a', 1, true], else: 'abort' },
          ],
        },
      },
    });
    expect(result).toEqual({
      ok: true,
      claims: {},
      request: {
        userinfo: {},
        id_token: {},
        _asc: {
          transformed_claims: { a: 1 },
          sao: {
            userinfo: [{ loc: '/email', method: 'exists', else: 'omit' }],
            id_token: [
              {
                loc: '/age',
                method: 'simple',
                value: 18,
                else: 'omit',
                what: ['/age', '/x'],
              },
              { loc: '/c', method: 'simple', values: ['a', 1, true], else: 'abort' },
            ],
          },
        },
      },
    });
  });

  it('keeps an empty _asc object and an empty sao', () => {
    expect(parse({ _asc: {} }).request).toEqual({ userinfo: {}, id_token: {}, _asc: {} });
    expect(parse({ _asc: { sao: {} } }).request).toEqual({
      userinfo: {},
      id_token: {},
      _asc: { sao: {} },
    });
  });

  describe('SAO rule validation', () => {
    const rule = (extra: Record<string, unknown>) =>
      parse({ _asc: { sao: { userinfo: [{ loc: '/a', else: 'omit', ...extra }] } } });
    const path = 'claims._asc.sao.userinfo[0]';

    it('reports the indexed path of the failing rule', () => {
      expect(parse({ _asc: { sao: { id_token: [{ loc: '/a', else: 'omit' }, 'x'] } } })).toEqual(
        bad('claims._asc.sao.id_token[1] must be an object')
      );
      expect(parse({ _asc: { sao: { userinfo: [[]] } } })).toEqual(
        bad(`${path} must be an object`)
      );
      expect(parse({ _asc: { sao: { userinfo: [null] } } })).toEqual(
        bad(`${path} must be an object`)
      );
    });

    it('validates loc', () => {
      expect(rule({ loc: 5 })).toEqual(bad(`${path}.loc must be a JSON Pointer string`));
      expect(rule({ loc: 'email' })).toEqual(bad(`${path}.loc must be a JSON Pointer string`));
      expect(rule({ loc: '' })).toEqual(bad(`${path}.loc must be a JSON Pointer string`));
      for (const loc of ['/__proto__', '/a/constructor', '/prototype/x']) {
        expect(rule({ loc })).toEqual(bad(`${path}.loc must not target prototype properties`));
      }
      expect(rule({ loc: '/a/~1b' }).ok).toBe(true);
    });

    it('validates method and else', () => {
      expect(rule({ method: 'regex' })).toEqual(
        bad(`${path}.method must be one of: exists, simple, schema`)
      );
      expect(rule({ else: 'drop' })).toEqual(bad(`${path}.else must be one of: abort, omit`));
      expect(rule({ else: undefined })).toEqual(bad(`${path}.else must be one of: abort, omit`));
      expect(rule({ method: 'schema' })).toEqual(bad(`${path}.method=schema is not supported`));
      expect(rule({ method: 'exists' }).ok).toBe(true);
    });

    it('validates value / values for method=simple', () => {
      const exactlyOne = bad(
        `${path} must contain exactly one of value or values for method=simple`
      );
      expect(rule({ method: 'simple' })).toEqual(exactlyOne);
      expect(rule({ method: 'simple', value: 'a', values: ['a'] })).toEqual(exactlyOne);
      expect(rule({ method: 'simple', value: {} })).toEqual(
        bad(`${path}.value must be a string, number, or boolean`)
      );
      expect(rule({ method: 'simple', value: null })).toEqual(
        bad(`${path}.value must be a string, number, or boolean`)
      );
      const valuesBad = bad(`${path}.values must be an array of strings, numbers, or booleans`);
      expect(rule({ method: 'simple', values: 'a' })).toEqual(valuesBad);
      expect(rule({ method: 'simple', values: [1, {}] })).toEqual(valuesBad);
      expect(rule({ method: 'simple', value: 0 }).ok).toBe(true);
      expect(rule({ method: 'simple', value: false }).ok).toBe(true);
      expect(rule({ method: 'simple', value: '' }).ok).toBe(true);
      expect(rule({ method: 'simple', values: [] }).ok).toBe(true);
    });

    it('does not require value / values for other methods', () => {
      const result = rule({ method: 'exists', value: 'ignored-but-kept' });
      expect(result.ok).toBe(true);
      expect((result.request?._asc?.sao?.userinfo ?? [])[0]).toEqual({
        loc: '/a',
        method: 'exists',
        value: 'ignored-but-kept',
        else: 'omit',
      });
    });

    it('validates what', () => {
      expect(rule({ else: 'abort', what: ['/a'] })).toEqual(
        bad(`${path}.what must not be used with else=abort`)
      );
      expect(rule({ else: 'abort', what: [] })).toEqual(
        bad(`${path}.what must not be used with else=abort`)
      );
      const whatBad = bad(`${path}.what must be an array of safe JSON Pointer strings`);
      expect(rule({ what: '/a' })).toEqual(whatBad);
      expect(rule({ what: [5] })).toEqual(whatBad);
      expect(rule({ what: ['a'] })).toEqual(whatBad);
      expect(rule({ what: ['/__proto__'] })).toEqual(whatBad);
      expect(rule({ what: ['/a', 'b'] })).toEqual(whatBad);
      expect(rule({ what: [] }).ok).toBe(true);
    });
  });
});

describe('evaluateClaimsForTarget', () => {
  const evaluate = (overrides: Record<string, unknown> = {}) =>
    evaluateClaimsForTarget({
      target: 'userinfo',
      availableClaims: {},
      grantedScopes: [],
      ...overrides,
    });

  const available = {
    sub: 'acct-1',
    name: 'Alice',
    email: 'alice@example.com',
    email_verified: true,
    phone_number: '+81 90',
    address: { country: 'JP' },
    birthdate: '1990-06-15',
    eduperson_assurance: ['x'],
    custom: 'c',
  };

  it('releases scope-bound claims for granted scopes only', () => {
    expect(evaluate({ availableClaims: available, grantedScopes: ['email'] })).toEqual({
      ok: true,
      claims: { email: 'alice@example.com', email_verified: true },
    });
    expect(
      evaluate({ availableClaims: available, grantedScopes: ['profile', 'address', 'phone'] })
    ).toEqual({
      ok: true,
      claims: {
        name: 'Alice',
        birthdate: '1990-06-15',
        phone_number: '+81 90',
        address: { country: 'JP' },
      },
    });
    expect(
      evaluate({ availableClaims: available, grantedScopes: ['eduperson_assurance'] })
    ).toEqual({ ok: true, claims: { eduperson_assurance: ['x'] } });
  });

  it('skips scope claims with includeScopeClaims=false and keeps initial claims', () => {
    expect(
      evaluate({
        availableClaims: available,
        grantedScopes: ['email'],
        includeScopeClaims: false,
        initialClaims: { sub: 'acct-1' },
      })
    ).toEqual({ ok: true, claims: { sub: 'acct-1' } });
    expect(
      evaluate({
        availableClaims: available,
        grantedScopes: ['email'],
        includeScopeClaims: true,
        initialClaims: { x: 1 },
      })
    ).toEqual({ ok: true, claims: { x: 1, email: 'alice@example.com', email_verified: true } });
  });

  it('does not copy undefined scope claims', () => {
    expect(evaluate({ availableClaims: { email: undefined }, grantedScopes: ['email'] })).toEqual({
      ok: true,
      claims: {},
    });
  });

  it('does not mutate initialClaims', () => {
    const initial = { a: 1 };
    evaluate({ availableClaims: available, grantedScopes: ['email'], initialClaims: initial });
    expect(initial).toEqual({ a: 1 });
  });

  describe('individual claim requests', () => {
    const req = (userinfo: ParsedClaimsRequest['userinfo']) => request({ userinfo });

    it('releases requested claims not bound to a scope (custom, sub)', () => {
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest: req({ custom: null, sub: null, missing: null }),
        })
      ).toEqual({ ok: true, claims: { custom: 'c', sub: 'acct-1' } });
    });

    it('uses the target section only', () => {
      expect(
        evaluate({
          target: 'id_token',
          availableClaims: available,
          claimsRequest: request({ userinfo: { custom: null }, id_token: { sub: null } }),
        })
      ).toEqual({ ok: true, claims: { sub: 'acct-1' } });
    });

    it('requires the scope unless the policy allows claims without scope', () => {
      const claimsRequest = req({ email: null });
      expect(evaluate({ availableClaims: available, claimsRequest })).toEqual({
        ok: true,
        claims: {},
      });
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest,
          clientPolicy: { allow_claims_without_scope: true },
        })
      ).toEqual({ ok: true, claims: { email: 'alice@example.com' } });
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest,
          clientPolicy: { allow_claims_without_scope: false },
        })
      ).toEqual({ ok: true, claims: {} });
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest,
          clientPolicy: null,
        })
      ).toEqual({ ok: true, claims: {} });
    });

    it('honours value and values constraints', () => {
      const get = (claim: Record<string, unknown>) =>
        evaluate({
          availableClaims: available,
          claimsRequest: req({ custom: claim }),
        });
      expect(get({ value: 'c' })).toEqual({ ok: true, claims: { custom: 'c' } });
      expect(get({ value: 'other' })).toEqual({ ok: true, claims: {} });
      expect(get({ values: ['x', 'c'] })).toEqual({ ok: true, claims: { custom: 'c' } });
      expect(get({ values: ['x'] })).toEqual({ ok: true, claims: {} });
      expect(get({ values: [] })).toEqual({ ok: true, claims: {} });
      expect(get({ essential: true })).toEqual({ ok: true, claims: { custom: 'c' } });
      // both constraints must hold
      expect(get({ value: 'c', values: ['x'] })).toEqual({ ok: true, claims: {} });
      expect(get({ value: 'x', values: ['c'] })).toEqual({ ok: true, claims: {} });
      // object values compare structurally
      expect(
        evaluate({
          availableClaims: { custom: { a: 1 } },
          claimsRequest: req({ custom: { value: { a: 1 } } }),
        })
      ).toEqual({ ok: true, claims: { custom: { a: 1 } } });
    });

    it('fails the request when the sub constraint does not match', () => {
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest: req({ sub: { value: 'someone-else' } }),
        })
      ).toEqual(bad('Requested sub claim value does not match authenticated subject'));
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest: req({ sub: { value: 'acct-1' } }),
        })
      ).toEqual({ ok: true, claims: { sub: 'acct-1' } });
    });

    it('checks the sub constraint against the subject the client receives', () => {
      const claimsRequest = req({ sub: { value: 'pairwise-1' } });
      expect(
        evaluate({ availableClaims: available, claimsRequest, subjectValue: 'pairwise-1' })
      ).toEqual({ ok: true, claims: { sub: 'acct-1' } });
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest: req({ sub: { value: 'acct-1' } }),
          subjectValue: 'pairwise-1',
        })
      ).toEqual(bad('Requested sub claim value does not match authenticated subject'));
    });

    it('fails an unsatisfied essential acr with login_required', () => {
      const claimsRequest = request({ id_token: { acr: { essential: true, value: 'high' } } });
      expect(
        evaluate({ target: 'id_token', availableClaims: { acr: 'low' }, claimsRequest })
      ).toEqual({
        ok: false,
        error: 'login_required',
        error_description: 'Requested essential acr claim could not be satisfied',
      });
      expect(
        evaluate({ target: 'id_token', availableClaims: { acr: 'high' }, claimsRequest })
      ).toEqual({ ok: true, claims: { acr: 'high' } });
      // not essential: the claim is just omitted
      expect(
        evaluate({
          target: 'id_token',
          availableClaims: { acr: 'low' },
          claimsRequest: request({ id_token: { acr: { value: 'high' } } }),
        })
      ).toEqual({ ok: true, claims: {} });
      expect(
        evaluate({
          target: 'id_token',
          availableClaims: { acr: 'low' },
          claimsRequest: request({ id_token: { acr: { essential: false, value: 'high' } } }),
        })
      ).toEqual({ ok: true, claims: {} });
    });
  });

  describe('claims_parameter_policy', () => {
    const claimsRequest = request({ userinfo: { email: null, name: null } });
    const run = (claims_parameter_policy: Record<string, string>, scopes: string[] = []) =>
      evaluate({
        availableClaims: available,
        claimsRequest,
        grantedScopes: scopes,
        includeScopeClaims: false,
        clientPolicy: { claims_parameter_policy },
      });

    it('forbidden wins even with the scope', () => {
      expect(run({ email: 'forbidden' }, ['email', 'profile'])).toEqual({
        ok: true,
        claims: { name: 'Alice' },
      });
    });

    it('claims_allowed releases without the scope', () => {
      expect(run({ email: 'claims_allowed' })).toEqual({
        ok: true,
        claims: { email: 'alice@example.com' },
      });
    });

    it('scope_required refuses without the scope even if the client allows it generally', () => {
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest,
          grantedScopes: [],
          includeScopeClaims: false,
          clientPolicy: {
            allow_claims_without_scope: true,
            claims_parameter_policy: { email: 'scope_required' },
          },
        })
      ).toEqual({ ok: true, claims: { name: 'Alice' } });
      expect(run({ email: 'scope_required' }, ['email'])).toEqual({
        ok: true,
        claims: { email: 'alice@example.com' },
      });
    });
  });

  describe('canReleaseClaim', () => {
    const scopes = (...s: string[]) => new Set(s);
    it('treats claims without a scope as releasable', () => {
      expect(canReleaseClaim('custom', scopes(), {})).toBe(true);
      expect(canReleaseClaim('sub', scopes(), {})).toBe(true);
    });
    it('requires the claim scope by default', () => {
      expect(canReleaseClaim('email', scopes(), {})).toBe(false);
      expect(canReleaseClaim('email', scopes('email'), {})).toBe(true);
      expect(canReleaseClaim('email', scopes('profile'), {})).toBe(false);
      expect(canReleaseClaim('email', scopes(), { allow_claims_without_scope: true })).toBe(true);
    });
    it('resolves policy by exact name, then stripped name, then base claim', () => {
      expect(
        canReleaseClaim('::age_over_18', scopes(), {
          claims_parameter_policy: { '::age_over_18': 'claims_allowed' },
        })
      ).toBe(true);
      expect(
        canReleaseClaim('::age_over_18', scopes(), {
          claims_parameter_policy: { age_over_18: 'claims_allowed' },
        })
      ).toBe(true);
      expect(
        canReleaseClaim('::age_over_18', scopes(), {
          claims_parameter_policy: { birthdate: 'claims_allowed' },
        })
      ).toBe(true);
      expect(
        canReleaseClaim('::age_over_18', scopes(), {
          claims_parameter_policy: { birthdate: 'forbidden' },
        })
      ).toBe(false);
      // the exact-name policy beats the base-claim policy
      expect(
        canReleaseClaim('::age_over_18', scopes(), {
          claims_parameter_policy: {
            '::age_over_18': 'claims_allowed',
            birthdate: 'forbidden',
          },
        })
      ).toBe(true);
      expect(
        canReleaseClaim('::age_over_18', scopes(), {
          claims_parameter_policy: { age_over_18: 'forbidden', birthdate: 'claims_allowed' },
        })
      ).toBe(false);
    });
    it('maps predefined transformed claims to the scope of their base claim', () => {
      expect(canReleaseClaim('::age_over_18', scopes('profile'), {})).toBe(true);
      expect(canReleaseClaim('::age_over_18', scopes(), {})).toBe(false);
      expect(canReleaseClaim('age_over_13', scopes('profile'), {})).toBe(true);
      expect(canReleaseClaim('age_over_20', scopes('profile'), {})).toBe(true);
      expect(canReleaseClaim('::email_domain', scopes('email'), {})).toBe(true);
      expect(canReleaseClaim('::email_domain', scopes('profile'), {})).toBe(false);
      expect(canReleaseClaim('::phone_country_code', scopes('phone'), {})).toBe(true);
      expect(canReleaseClaim('::phone_country_code', scopes('email'), {})).toBe(false);
      expect(canReleaseClaim('::address_country', scopes('address'), {})).toBe(true);
      expect(canReleaseClaim('::address_country', scopes('phone'), {})).toBe(false);
    });
  });

  describe('predefined transformed claims (ASC)', () => {
    const asc = (claims: string[]) =>
      request({
        userinfo: Object.fromEntries(claims.map((c) => [c, null])),
        _asc: {},
      });
    const run = (claims: string[], extra: Record<string, unknown> = {}) =>
      evaluate({
        availableClaims: available,
        claimsRequest: asc(claims),
        grantedScopes: ['profile', 'email', 'phone', 'address'],
        includeScopeClaims: false,
        requestIntegrityProtected: true,
        ...extra,
      });

    it('computes the predefined claims from the available claims', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));
      expect(
        run([
          '::age_over_13',
          '::age_over_18',
          '::age_over_20',
          '::email_domain',
          '::phone_country_code',
          '::address_country',
        ])
      ).toEqual({
        ok: true,
        claims: {
          '::age_over_13': true,
          '::age_over_18': true,
          '::age_over_20': true,
          '::email_domain': 'example.com',
          '::phone_country_code': '+81',
          '::address_country': 'JP',
        },
      });
    });

    it('parses the phone country code by E.164 prefix, not by greedy digit count', () => {
      const code = (phone: string) =>
        (
          run(['::phone_country_code'], {
            availableClaims: { phone_number: phone },
          }) as { claims: Record<string, unknown> }
        ).claims['::phone_country_code'];
      expect(code('+81 90 1234')).toBe('+81');
      expect(code('  +353 1 234')).toBe('+353');
      expect(code('+14155550100')).toBe('+1');
      expect(code('+442071234567')).toBe('+44');
      expect(code('+971 4 123')).toBe('+971');
      expect(code('+420 2 123')).toBe('+420');
      expect(code('+79001234567')).toBe('+7');
      expect(code('+7')).toBe('+7');
      expect(code('+35')).toBe('');
      expect(code('+0 12')).toBe('');
      expect(code('0811')).toBe('');
      expect(code('+')).toBe('');
      expect(code('x+81')).toBe('');
    });

    it('computes email_domain, and omits it when absent or not a string', () => {
      const domain = (email: unknown) =>
        (
          run(['::email_domain'], {
            availableClaims: { email },
          }) as { claims: Record<string, unknown> }
        ).claims;
      expect(domain('a@b.c')).toEqual({ '::email_domain': 'b.c' });
      expect(domain('no-at-sign')).toEqual({ '::email_domain': '' });
      expect(domain(5)).toEqual({});
      expect(domain(undefined)).toEqual({});
    });

    it('omits address_country when the address is not an object with a string country', () => {
      const country = (address: unknown) =>
        (
          run(['::address_country'], {
            availableClaims: { address },
          }) as { claims: Record<string, unknown> }
        ).claims;
      expect(country({ country: 'US' })).toEqual({ '::address_country': 'US' });
      expect(country({ country: 5 })).toEqual({});
      expect(country({})).toEqual({});
      expect(country('US')).toEqual({});
      expect(country([{ country: 'US' }])).toEqual({});
      expect(country(null)).toEqual({});
    });

    it('computes age thresholds around the birthday', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));
      const over18 = (birthdate: unknown) =>
        (
          run(['::age_over_18'], { availableClaims: { birthdate } }) as {
            claims: Record<string, unknown>;
          }
        ).claims;
      expect(over18('2008-06-15')).toEqual({ '::age_over_18': true }); // turns 18 today
      expect(over18('2008-06-16')).toEqual({ '::age_over_18': false }); // tomorrow
      expect(over18('2008-07-01')).toEqual({ '::age_over_18': false }); // later month
      expect(over18('2008-05-31')).toEqual({ '::age_over_18': true }); // earlier month
      expect(over18('2008-12-31')).toEqual({ '::age_over_18': false });
      expect(over18('2009-01-01')).toEqual({ '::age_over_18': false });
      expect(over18('1990-01-01')).toEqual({ '::age_over_18': true });
    });

    it('rejects malformed birthdates', () => {
      vi.useFakeTimers();
      vi.setSystemTime(new Date('2026-06-15T12:00:00Z'));
      const over18 = (birthdate: unknown) =>
        (
          run(['::age_over_18'], { availableClaims: { birthdate } }) as {
            claims: Record<string, unknown>;
          }
        ).claims;
      for (const value of [
        5,
        undefined,
        '1990-1-1',
        '19900101',
        '1990-13-01',
        '1990-00-10',
        '1990-02-30',
        '1990-04-31',
        '1990-01-00',
        '1990-01-32',
        '0000-01-01',
        '1990-01-01T00:00',
        ' 1990-01-01',
        '1990-01-01 ',
        'x1990-01-01',
      ]) {
        expect(over18(value)).toEqual({});
      }
      expect(over18('2000-02-29')).toEqual({ '::age_over_18': true });
      expect(over18('1999-02-29')).toEqual({});
      expect(over18('2000-12-31')).toEqual({ '::age_over_18': true });
      expect(over18('1990-01-31')).toEqual({ '::age_over_18': true });
    });

    it('only applies when the request and policy allow ASC', () => {
      const claims = ['::email_domain'];
      // protected-request requirement
      expect(run(claims, { requestIntegrityProtected: false })).toEqual({ ok: true, claims: {} });
      expect(run(claims, { requestIntegrityProtected: undefined })).toEqual({
        ok: true,
        claims: {},
      });
      expect(
        run(claims, {
          requestIntegrityProtected: false,
          clientPolicy: { asc_protected_request_required: false },
        })
      ).toEqual({ ok: true, claims: { '::email_domain': 'example.com' } });
      expect(
        run(claims, {
          requestIntegrityProtected: false,
          clientPolicy: { asc_protected_request_required: true },
        })
      ).toEqual({ ok: true, claims: {} });
      // policy switches
      expect(run(claims, { clientPolicy: { asc_enabled: false } })).toEqual({
        ok: true,
        claims: {},
      });
      expect(run(claims, { clientPolicy: { asc_transformed_claims_enabled: false } })).toEqual({
        ok: true,
        claims: {},
      });
      expect(run(claims, { clientPolicy: { asc_transformed_claims_enabled: true } })).toEqual({
        ok: true,
        claims: { '::email_domain': 'example.com' },
      });
      // allow list
      expect(
        run(claims, { clientPolicy: { asc_allowed_transformed_claims: ['age_over_18'] } })
      ).toEqual({ ok: true, claims: {} });
      expect(
        run(claims, { clientPolicy: { asc_allowed_transformed_claims: ['email_domain'] } })
      ).toEqual({ ok: true, claims: { '::email_domain': 'example.com' } });
      // unknown predefined names never resolve, even when allowed
      expect(
        run(['::unknown'], {
          availableClaims: { unknown: 'x' },
          clientPolicy: { asc_allowed_transformed_claims: ['unknown'] },
        })
      ).toEqual({ ok: true, claims: {} });
      // the `::` prefix is required
      expect(run(['email_domain'])).toEqual({ ok: true, claims: {} });
    });

    it('detects the ASC feature from :: claims in either section or from _asc', () => {
      const base = {
        availableClaims: available,
        grantedScopes: ['email'],
        includeScopeClaims: false,
        requestIntegrityProtected: true,
      };
      expect(
        evaluate({ ...base, claimsRequest: request({ userinfo: { '::email_domain': null } }) })
      ).toEqual({ ok: true, claims: { '::email_domain': 'example.com' } });
      expect(
        evaluate({
          ...base,
          target: 'id_token',
          claimsRequest: request({ id_token: { '::email_domain': null } }),
        })
      ).toEqual({ ok: true, claims: { '::email_domain': 'example.com' } });
      // a :: claim in the other section also turns the feature on for this target
      expect(
        evaluate({
          ...base,
          claimsRequest: request({
            userinfo: { '::email_domain': null },
            id_token: { '::age_over_18': null },
          }),
        }).ok
      ).toBe(true);
      expect(
        evaluate({
          ...base,
          target: 'id_token',
          claimsRequest: request({
            userinfo: { '::email_domain': null },
            id_token: { '::email_domain': null },
          }),
        })
      ).toEqual({ ok: true, claims: { '::email_domain': 'example.com' } });
      expect(evaluate({ ...base, claimsRequest: undefined })).toEqual({ ok: true, claims: {} });
    });

    it('rejects custom transformed_claims for ASC-enabled clients', () => {
      const claimsRequest = request({ _asc: { transformed_claims: { x: {} } } });
      const rejected = bad(
        'Custom transformed_claims are not supported; use predefined transformed claims'
      );
      expect(evaluate({ claimsRequest })).toEqual(rejected);
      expect(evaluate({ claimsRequest, clientPolicy: { asc_enabled: true } })).toEqual(rejected);
      expect(evaluate({ claimsRequest, clientPolicy: { asc_enabled: false } })).toEqual({
        ok: true,
        claims: {},
      });
    });
  });

  describe('SAO rules', () => {
    const sao = (rules: SAORule[], extra: Partial<ParsedClaimsRequest> = {}) =>
      request({ userinfo: {}, _asc: { sao: { userinfo: rules } }, ...extra });
    const run = (rules: SAORule[], overrides: Record<string, unknown> = {}) =>
      evaluate({
        availableClaims: available,
        claimsRequest: sao(rules),
        grantedScopes: ['email', 'profile'],
        requestIntegrityProtected: true,
        ...overrides,
      });

    it('aborts when a rule does not match and else=abort', () => {
      expect(run([{ loc: '/missing', else: 'abort' }])).toEqual(
        bad('ASC SAO abort triggered for /missing')
      );
      expect(run([{ loc: '/name', else: 'abort' }]).ok).toBe(true);
    });

    it('omits the located claim (or the listed ones) when a rule does not match', () => {
      const claimsOf = (rules: SAORule[]) =>
        (run(rules) as { claims: Record<string, unknown> }).claims;
      expect(
        claimsOf([{ loc: '/email', method: 'simple', value: 'x@y.z', else: 'omit' }])
      ).not.toHaveProperty('email');
      expect(
        claimsOf([
          {
            loc: '/email',
            method: 'simple',
            value: 'x@y.z',
            else: 'omit',
            what: ['/name', '/email_verified'],
          },
        ])
      ).toEqual(expect.objectContaining({ email: 'alice@example.com' }));
      const withWhat = claimsOf([
        {
          loc: '/email',
          method: 'simple',
          value: 'x@y.z',
          else: 'omit',
          what: ['/name', '/email_verified'],
        },
      ]);
      expect(withWhat).not.toHaveProperty('name');
      expect(withWhat).not.toHaveProperty('email_verified');
      // an empty `what` falls back to the located claim
      expect(
        claimsOf([{ loc: '/email', method: 'simple', value: 'x@y.z', else: 'omit', what: [] }])
      ).not.toHaveProperty('email');
    });

    it('matches simple rules by value and values', () => {
      const claimsOf = (rules: SAORule[]) =>
        (run(rules) as { claims: Record<string, unknown> }).claims;
      expect(
        claimsOf([{ loc: '/name', method: 'simple', value: 'Alice', else: 'omit' }])
      ).toHaveProperty('name', 'Alice');
      expect(
        claimsOf([{ loc: '/name', method: 'simple', values: ['Bob', 'Alice'], else: 'omit' }])
      ).toHaveProperty('name', 'Alice');
      expect(
        claimsOf([{ loc: '/name', method: 'simple', values: ['Bob'], else: 'omit' }])
      ).not.toHaveProperty('name');
      expect(
        claimsOf([{ loc: '/name', method: 'simple', values: [], else: 'omit' }])
      ).not.toHaveProperty('name');
      // a simple rule with neither value nor values never matches
      expect(claimsOf([{ loc: '/name', method: 'simple', else: 'omit' }])).not.toHaveProperty(
        'name'
      );
      // value: false / 0 / '' are still compared
      expect(
        (
          run([{ loc: '/flag', method: 'simple', value: false, else: 'omit' }], {
            initialClaims: { flag: false },
          }) as { claims: Record<string, unknown> }
        ).claims
      ).toHaveProperty('flag', false);
      // exists method only checks presence
      expect(claimsOf([{ loc: '/name', method: 'exists', else: 'omit' }])).toHaveProperty('name');
      expect(claimsOf([{ loc: '/name', else: 'omit' }])).toHaveProperty('name');
    });

    it('resolves nested JSON pointers, arrays and escapes', () => {
      // Nested initial values are shared with the output, so each evaluation gets fresh ones.
      const fresh = () => ({
        address: { country: 'JP', 'a/b': 'slash', 'c~d': 'tilde' },
        list: ['x', 'y'],
      });
      const claimsOf = (rules: SAORule[]) =>
        (run(rules, { initialClaims: fresh() }) as { claims: Record<string, unknown> }).claims;
      const aborts = (loc: string) =>
        run([{ loc, else: 'abort' }], { initialClaims: fresh() }).ok === false;
      expect(aborts('/address/country')).toBe(false);
      expect(aborts('/address/a~1b')).toBe(false);
      expect(aborts('/address/c~0d')).toBe(false);
      expect(aborts('/address/nope')).toBe(true);
      expect(aborts('/list/0')).toBe(false);
      expect(aborts('/list/1')).toBe(false);
      expect(aborts('/list/2')).toBe(true);
      expect(aborts('/list/-1')).toBe(true);
      expect(aborts('/list/x')).toBe(true);
      expect(aborts('/list/1.5')).toBe(true);
      expect(aborts('/list/0/deeper')).toBe(true);
      expect(aborts('/address/country/deeper')).toBe(true);
      expect(aborts('/address/hasOwnProperty')).toBe(true);
      expect(aborts('/address/toString')).toBe(true);
      // deletion paths
      expect(
        claimsOf([{ loc: '/address/country', method: 'simple', value: 'US', else: 'omit' }])
      ).toHaveProperty('address', { 'a/b': 'slash', 'c~d': 'tilde' });
      expect(
        claimsOf([{ loc: '/list/0', method: 'simple', value: 'nope', else: 'omit' }])
      ).toHaveProperty('list', ['y']);
      expect(claimsOf([{ loc: '/list/zzz', else: 'omit' }])).toHaveProperty('list', ['x', 'y']);
    });

    it('deletes through nested paths and ignores unsafe or impossible targets', () => {
      const fresh = () => ({ a: { b: { c: 1, d: 2 } }, arr: [{ k: 1 }, { k: 2 }], s: 'str' });
      const claimsOf = (what: string[]) =>
        (
          run([{ loc: '/missing', else: 'omit', what }], { initialClaims: fresh() }) as {
            claims: Record<string, unknown>;
          }
        ).claims;
      expect(claimsOf(['/a/b/c'])).toHaveProperty('a', { b: { d: 2 } });
      expect(claimsOf(['/arr/0/k'])).toHaveProperty('arr', [{}, { k: 2 }]);
      expect(claimsOf(['/arr/1'])).toHaveProperty('arr', [{ k: 1 }]);
      expect(claimsOf(['/arr/x'])).toHaveProperty('arr', [{ k: 1 }, { k: 2 }]);
      expect(claimsOf(['/arr/1.5'])).toHaveProperty('arr', [{ k: 1 }, { k: 2 }]);
      expect(claimsOf(['/s/deeper'])).toHaveProperty('s', 'str');
      expect(claimsOf(['/nope/deeper/more'])).toEqual(expect.objectContaining({ s: 'str' }));
      expect(claimsOf(['/a/__proto__/x'])).toHaveProperty('a', { b: { c: 1, d: 2 } });
      expect(claimsOf(['/a/b/constructor'])).toHaveProperty('a', { b: { c: 1, d: 2 } });
      expect(claimsOf(['/a/prototype'])).toHaveProperty('a', { b: { c: 1, d: 2 } });
      expect(claimsOf([''])).toEqual(expect.objectContaining({ s: 'str' }));
    });

    it('can skip SAO with applySAO=false and ignores them when ASC does not apply', () => {
      const rules: SAORule[] = [{ loc: '/missing', else: 'abort' }];
      expect(run(rules, { applySAO: false }).ok).toBe(true);
      expect(run(rules, { applySAO: true }).ok).toBe(false);
      expect(run(rules, { requestIntegrityProtected: false }).ok).toBe(true);
      expect(run(rules, { clientPolicy: { asc_sao_enabled: false } }).ok).toBe(true);
      expect(run(rules, { clientPolicy: { asc_sao_enabled: true } }).ok).toBe(false);
      expect(run(rules, { clientPolicy: { asc_enabled: false } }).ok).toBe(true);
      expect(run([], { claimsRequest: sao([]) }).ok).toBe(true);
    });

    it('SAO rules replace the claim-value restrictions', () => {
      // with SAO active, value constraints in the claim request are not enforced
      const claimsRequest = request({
        userinfo: { custom: { value: 'other' } },
        _asc: { sao: { userinfo: [{ loc: '/custom', else: 'omit' }] } },
      });
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest,
          grantedScopes: [],
          requestIntegrityProtected: true,
        })
      ).toEqual({ ok: true, claims: { custom: 'c' } });
      // without SAO they are
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest: request({ userinfo: { custom: { value: 'other' } } }),
          grantedScopes: [],
        })
      ).toEqual({ ok: true, claims: {} });
    });

    it('compares the subject the client receives and restores the account id', () => {
      const claimsRequest = request({
        userinfo: { sub: null },
        _asc: {
          sao: {
            userinfo: [{ loc: '/sub', method: 'simple', value: 'pairwise-1', else: 'abort' }],
          },
        },
      });
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest,
          grantedScopes: [],
          requestIntegrityProtected: true,
          subjectValue: 'pairwise-1',
        })
      ).toEqual({ ok: true, claims: { sub: 'acct-1' } });
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest,
          grantedScopes: [],
          requestIntegrityProtected: true,
        })
      ).toEqual(bad('ASC SAO abort triggered for /sub'));
      // a rule that removes sub leaves it removed
      const omitting = request({
        userinfo: { sub: null },
        _asc: {
          sao: {
            userinfo: [{ loc: '/sub', method: 'simple', value: 'nope', else: 'omit' }],
          },
        },
      });
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest: omitting,
          grantedScopes: [],
          requestIntegrityProtected: true,
          subjectValue: 'pairwise-1',
        })
      ).toEqual({ ok: true, claims: {} });
      // without sub in the output nothing is swapped in
      expect(
        evaluate({
          availableClaims: available,
          claimsRequest: request({
            userinfo: {},
            _asc: { sao: { userinfo: [{ loc: '/sub', else: 'abort' }] } },
          }),
          grantedScopes: [],
          requestIntegrityProtected: true,
          subjectValue: 'pairwise-1',
        })
      ).toEqual(bad('ASC SAO abort triggered for /sub'));
    });
  });
});

describe('hasSAORulesForTarget', () => {
  it('requires at least one rule for the target', () => {
    expect(hasSAORulesForTarget(undefined, 'userinfo')).toBe(false);
    expect(hasSAORulesForTarget(request(), 'userinfo')).toBe(false);
    expect(hasSAORulesForTarget(request({ _asc: { sao: { userinfo: [] } } }), 'userinfo')).toBe(
      false
    );
    const rules: SAORule[] = [{ loc: '/a', else: 'omit' }];
    expect(hasSAORulesForTarget(request({ _asc: { sao: { userinfo: rules } } }), 'userinfo')).toBe(
      true
    );
    expect(hasSAORulesForTarget(request({ _asc: { sao: { userinfo: rules } } }), 'id_token')).toBe(
      false
    );
  });
});

describe('buildStandardUserClaims', () => {
  it('maps falsy strings to undefined and keeps present ones', () => {
    const claims = buildStandardUserClaims({
      name: 'N',
      family_name: '',
      given_name: null,
      middle_name: 'M',
      nickname: 'Nick',
      preferred_username: 'pu',
      profile: 'https://p',
      picture: 'https://pic',
      website: 'https://w',
      gender: 'g',
      birthdate: '2000-01-01',
      zoneinfo: 'UTC',
      locale: 'en',
      updated_at: 1700000000,
      email: 'e@x',
      email_verified: false,
      phone_number: '+1',
      phone_number_verified: true,
      address: { country: 'JP' },
    });
    expect(claims).toEqual({
      name: 'N',
      family_name: undefined,
      given_name: undefined,
      middle_name: 'M',
      nickname: 'Nick',
      preferred_username: 'pu',
      profile: 'https://p',
      picture: 'https://pic',
      website: 'https://w',
      gender: 'g',
      birthdate: '2000-01-01',
      zoneinfo: 'UTC',
      locale: 'en',
      updated_at: 1700000000,
      email: 'e@x',
      email_verified: false,
      phone_number: '+1',
      phone_number_verified: true,
      address: { country: 'JP' },
    });
    expect(Object.keys(claims)).toEqual([
      'name',
      'family_name',
      'given_name',
      'middle_name',
      'nickname',
      'preferred_username',
      'profile',
      'picture',
      'website',
      'gender',
      'birthdate',
      'zoneinfo',
      'locale',
      'updated_at',
      'email',
      'email_verified',
      'phone_number',
      'phone_number_verified',
      'address',
    ]);
  });

  it('maps null booleans to undefined', () => {
    const claims = buildStandardUserClaims({ email_verified: null, phone_number_verified: null });
    expect(claims.email_verified).toBeUndefined();
    expect(claims.phone_number_verified).toBeUndefined();
    expect(claims.name).toBeUndefined();
  });

  it('parses a JSON address string and drops an unparsable one', () => {
    expect(buildStandardUserClaims({ address: '{"country":"US"}' }).address).toEqual({
      country: 'US',
    });
    expect(buildStandardUserClaims({ address: 'not json' }).address).toBeUndefined();
    expect(buildStandardUserClaims({ address: null }).address).toBeUndefined();
    expect(buildStandardUserClaims({}).address).toBeUndefined();
    expect(buildStandardUserClaims({ address: { country: 'FR' } }).address).toEqual({
      country: 'FR',
    });
  });

  it('normalizes updated_at to seconds, defaulting to now', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2030-01-01T00:00:00.900Z'));
    expect(buildStandardUserClaims({ updated_at: 1700000000 }).updated_at).toBe(1700000000);
    expect(buildStandardUserClaims({ updated_at: 1700000000999 }).updated_at).toBe(1700000000);
    expect(buildStandardUserClaims({ updated_at: 999999999999 }).updated_at).toBe(999999999999);
    expect(buildStandardUserClaims({ updated_at: 1e12 }).updated_at).toBe(1e9);
    expect(buildStandardUserClaims({ updated_at: 0 }).updated_at).toBe(1893456000);
    expect(buildStandardUserClaims({ updated_at: null }).updated_at).toBe(1893456000);
    expect(buildStandardUserClaims({}).updated_at).toBe(1893456000);
  });
});

describe('user attribute names', () => {
  it('withStandardUserAttributeNames maps neutral aliases only when the claim is absent', () => {
    expect(withStandardUserAttributeNames({ display_name: 'D', picture_url: 'U' })).toEqual({
      display_name: 'D',
      picture_url: 'U',
      name: 'D',
      picture: 'U',
    });
    expect(
      withStandardUserAttributeNames({ name: 'Own', display_name: 'D', picture: 'P' })
    ).toEqual({ name: 'Own', display_name: 'D', picture: 'P' });
    expect(withStandardUserAttributeNames({ name: undefined, display_name: 'D' }).name).toBe(
      undefined
    );
    expect(withStandardUserAttributeNames({ other: 1 })).toEqual({ other: 1 });
    const input = { display_name: 'D' };
    withStandardUserAttributeNames(input);
    expect(input).toEqual({ display_name: 'D' });
  });

  it('standardUserAttributeNames resolves aliases and drops custom attributes', () => {
    expect(
      standardUserAttributeNames([
        'display_name',
        'picture_url',
        'email',
        'custom_attr',
        'name',
        'address',
        'updated_at',
        'email',
      ])
    ).toEqual(['name', 'picture', 'email', 'address', 'updated_at']);
    expect(standardUserAttributeNames([])).toEqual([]);
    expect(standardUserAttributeNames(['sub', 'locale', 'phone_number_verified'])).toEqual([
      'locale',
      'phone_number_verified',
    ]);
    for (const name of [
      'family_name',
      'given_name',
      'middle_name',
      'nickname',
      'preferred_username',
      'profile',
      'website',
      'gender',
      'birthdate',
      'zoneinfo',
      'email_verified',
      'phone_number',
    ]) {
      expect(standardUserAttributeNames([name])).toEqual([name]);
    }
  });
});
