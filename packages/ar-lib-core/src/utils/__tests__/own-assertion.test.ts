import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  buildR2IssuerSet,
  normalizeIssuerExact,
  r1Refuses,
  r2Matches,
  refuseOwnAssertion,
} from '../own-assertion';
import { getTenantBindingPolicyFromContext } from '../../middleware/request-context';
import type { TenantBindingPolicy } from '../tenant-binding-policy';

const FAMILY_A = 'AAAAAAAAAAAAAAAAAAAAAA';
const FAMILY_OLD = 'oooooooooooooooooooooo';
const FAMILY_OTHER = 'zzzzzzzzzzzzzzzzzzzzzz';
const configured = { AUTHRIM_TOKEN_FAMILY_ID: `${FAMILY_A},${FAMILY_OLD}` };

describe('R1 (ownership marker in the protected header)', () => {
  it('refuses this deployment family id, an appended older id, and unset', () => {
    expect(r1Refuses({ alg: 'RS256', authrim_own: FAMILY_A }, configured)).toBe(true);
    expect(r1Refuses({ alg: 'RS256', authrim_own: FAMILY_OLD }, configured)).toBe(true);
    expect(r1Refuses({ alg: 'RS256', authrim_own: 'unset' }, configured)).toBe(true);
  });

  it('refuses authrim_gb without authrim_own', () => {
    expect(r1Refuses({ alg: 'RS256', authrim_gb: 1 }, configured)).toBe(true);
  });

  it('refuses any marker when the family id is not configured (or invalid)', () => {
    expect(r1Refuses({ alg: 'RS256', authrim_own: FAMILY_OTHER }, {})).toBe(true);
    expect(r1Refuses({ alg: 'RS256', authrim_gb: 1, authrim_own: FAMILY_OTHER }, undefined)).toBe(
      true
    );
    expect(
      r1Refuses({ alg: 'RS256', authrim_own: FAMILY_OTHER }, { AUTHRIM_TOKEN_FAMILY_ID: 'bad' })
    ).toBe(true);
  });

  it('does not refuse another deployment family id, unknown members, or typ at+jwt', () => {
    expect(r1Refuses({ alg: 'RS256', authrim_own: FAMILY_OTHER }, configured)).toBe(false);
    expect(r1Refuses({ alg: 'RS256', authrim_gb: 1, authrim_own: FAMILY_OTHER }, configured)).toBe(
      false
    );
    expect(r1Refuses({ alg: 'ES256', typ: 'at+jwt', kid: 'k', x_vendor: 1 }, configured)).toBe(
      false
    );
    expect(r1Refuses({ alg: 'ES256', typ: 'dc+sd-jwt' }, {})).toBe(false);
  });
});

describe('normalizeIssuerExact', () => {
  it('lower-cases scheme and host, drops the default port and one trailing slash, keeps the path', () => {
    expect(normalizeIssuerExact('HTTPS://Issuer.Example.COM:443/')).toBe(
      'https://issuer.example.com'
    );
    expect(normalizeIssuerExact('https://issuer.example.com/t/a/')).toBe(
      'https://issuer.example.com/t/a'
    );
    expect(normalizeIssuerExact('https://issuer.example.com/T//')).toBe(
      'https://issuer.example.com/T/'
    );
    expect(normalizeIssuerExact('http://issuer.example.com:80')).toBe('http://issuer.example.com');
    expect(normalizeIssuerExact('https://issuer.example.com:8443')).toBe(
      'https://issuer.example.com:8443'
    );
  });

  it('keeps other identifiers as they are and rejects unusable values', () => {
    expect(normalizeIssuerExact('did:web:issuer.example.com')).toBe('did:web:issuer.example.com');
    for (const value of [
      '',
      42,
      null,
      'https://user@issuer.example.com',
      'https://issuer.example.com?x=1',
      'https://issuer.example.com#f',
      'https://',
    ]) {
      expect(normalizeIssuerExact(value)).toBeNull();
    }
  });
});

describe('R2 (exact known issuer strings)', () => {
  const env = { BASE_DOMAIN: 'authrim.test', ISSUER_URL: 'https://legacy.example.com' };
  const request = new Request('https://acme.authrim.test/token', {
    headers: { Host: 'acme.authrim.test' },
  });
  const policy: TenantBindingPolicy = {
    allowedHosts: ['acme.authrim.test', 'login.acme.example'],
    allowedIdentifiers: ['https://login.acme.example', 'did:web:login.acme.example'],
  };
  const set = buildR2IssuerSet({ env, tenantId: 'acme', request, policy });

  it.each([
    'https://legacy.example.com',
    'https://acme.authrim.test',
    'https://acme.authrim.test/',
    'did:web:acme.authrim.test',
    'https://acme.authrim.test/oauth/admin-agent',
    'https://legacy.example.com/oauth/admin-agent',
    'https://acme.authrim.test/vci',
    'https://login.acme.example',
    'did:web:login.acme.example',
  ])('refuses %s', (iss) => {
    expect(r2Matches(set, iss)).toBe(true);
  });

  it.each([
    'https://acme.authrim.test.evil',
    'https://acme.authrim.test/other',
    'https://other.authrim.test',
    'https://login.acme.example/oauth/admin-agent',
    'https://partner.example.com',
  ])('does not refuse %s', (iss) => {
    expect(r2Matches(set, iss)).toBe(false);
  });

  it('includes the naked-domain canonical issuer when configured', () => {
    const naked = buildR2IssuerSet({
      env: {
        BASE_DOMAIN: 'authrim.test',
        NAKED_DOMAIN_AS_ISSUER: 'true',
        PRIMARY_TENANT_ID: 'main',
      },
      tenantId: 'main',
      request: null,
      policy: null,
    });
    expect(r2Matches(naked, 'https://authrim.test')).toBe(true);
  });

  it('matches less, and never throws, when the policy lookup did not happen or the env is broken', () => {
    const withoutPolicy = buildR2IssuerSet({ env, tenantId: 'acme', request, policy: null });
    expect(r2Matches(withoutPolicy, 'https://login.acme.example')).toBe(false);
    expect(r2Matches(withoutPolicy, 'https://acme.authrim.test')).toBe(true);
    expect(() =>
      buildR2IssuerSet({ env: { BASE_DOMAIN: 'authrim.test' }, tenantId: '', request, policy })
    ).not.toThrow();
    expect(buildR2IssuerSet({ env: {}, tenantId: null, request: null, policy: null }).size).toBe(0);
  });
});

describe('refuseOwnAssertion', () => {
  afterEach(() => vi.restoreAllMocks());

  function context(policy: TenantBindingPolicy | null, envExtra: Record<string, unknown> = {}) {
    const values = new Map<string, unknown>([['tenantId', 'acme']]);
    if (policy) values.set('tenantBindingPolicy', policy);
    // Any binding read throws: the rules must not read.
    const forbidden = new Proxy(
      {},
      {
        get() {
          throw new Error('unexpected_read');
        },
      }
    );
    return {
      env: {
        BASE_DOMAIN: 'authrim.test',
        AUTHRIM_TOKEN_FAMILY_ID: FAMILY_A,
        KEY_MANAGER: forbidden,
        AUTHRIM_CONFIG: forbidden,
        DB: forbidden,
        ...envExtra,
      } as never,
      req: { raw: new Request('https://acme.authrim.test/token') },
      get: (key: string) => values.get(key),
    };
  }

  it('refuses R1 first, then R2, and makes no read', () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const c = context(null);
    expect(
      refuseOwnAssertion(c, {
        header: { alg: 'RS256', authrim_own: FAMILY_A },
        payload: { iss: 'https://partner.example.com' },
      })
    ).toEqual({ rule: 'R1' });
    expect(
      refuseOwnAssertion(c, {
        header: { alg: 'RS256' },
        payload: { iss: 'https://acme.authrim.test' },
      })
    ).toEqual({ rule: 'R2' });
    expect(
      refuseOwnAssertion(c, {
        header: { alg: 'RS256', authrim_own: FAMILY_OTHER, x_vendor: true },
        payload: { iss: 'https://partner.example.com' },
      })
    ).toBeNull();
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('uses the binding policy the request context left, when there is one', () => {
    const policy: TenantBindingPolicy = {
      allowedHosts: ['login.acme.example'],
      allowedIdentifiers: ['https://login.acme.example'],
    };
    const header = { alg: 'RS256' };
    const payload = { iss: 'https://login.acme.example' };
    expect(refuseOwnAssertion(context(policy), { header, payload })).toEqual({ rule: 'R2' });
    expect(refuseOwnAssertion(context(null), { header, payload })).toBeNull();
    expect(getTenantBindingPolicyFromContext(context(policy))).toEqual(policy);
    expect(getTenantBindingPolicyFromContext(context(null))).toBeNull();
  });
});
