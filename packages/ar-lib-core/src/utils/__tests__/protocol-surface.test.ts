/**
 * The protocol surface: the no-op contract without a declaration, the digest, the early-check
 * hook and the membership check.
 */
import { describe, expect, it, vi } from 'vitest';
import { protocolSurface, surfaceAllows, surfaceDigest, surfaceRefusal } from '../protocol-surface';
import type { OidcProtocolSurface, OidcSurfaceFeature } from '../../types/oidc-protocol-surface';

function surface(overrides: Partial<OidcProtocolSurface> = {}): OidcProtocolSurface {
  return {
    version: 2,
    endpoints: ['discovery', 'jwks', 'webfinger'],
    grantTypes: [],
    responseTypes: [],
    responseModes: [],
    subjectTypes: ['public'],
    tokenEndpointAuthMethods: [],
    requestObjects: { byValue: false },
    logout: [],
    features: [],
    ...overrides,
  };
}

function envOf(declared: unknown) {
  return { OIDC_PROTOCOL_SURFACE: declared as OidcProtocolSurface };
}

describe('protocol surface', () => {
  it('no surface (Cloudflare): everything mounted, a constant digest, no refusal', () => {
    expect(protocolSurface({})).toBeNull();
    expect(surfaceDigest({})).toBe('full');
    expect(surfaceRefusal({}, 'client_jwks_uri')).toBeNull();
    expect(surfaceAllows({}, 'endpoint', 'token')).toBe(true);
    expect(surfaceAllows({}, 'grant', 'anything')).toBe(true);
  });

  it('a well-formed surface parses and is returned as declared', () => {
    const declared = surface({ features: ['dpop'] });
    expect(protocolSurface(envOf(declared))).toBe(declared);
  });

  it('a declared but empty surface is not the full surface', () => {
    expect(surfaceDigest(envOf(surface()))).toMatch(/^v2-\{/);
  });

  it('digests stably regardless of list order and duplicates, and differs per content', () => {
    const a = surfaceDigest(
      envOf(surface({ endpoints: ['jwks', 'discovery', 'webfinger'], features: ['dpop', 'par'] }))
    );
    const b = surfaceDigest(
      envOf(
        surface({
          endpoints: ['webfinger', 'discovery', 'jwks', 'jwks'],
          features: ['par', 'dpop'],
        })
      )
    );
    const c = surfaceDigest(envOf(surface({ features: ['par'] })));
    expect(a).toBe(b);
    expect(c).not.toBe(a);
    expect(surfaceDigest(envOf(surface({ requestObjects: { byValue: true } })))).not.toBe(
      surfaceDigest(envOf(surface()))
    );
  });

  it('the digest is a readable canonical string with sorted lists', () => {
    expect(surfaceDigest(envOf(surface({ endpoints: ['jwks', 'discovery'] })))).toBe(
      'v2-{"endpoints":["discovery","jwks"],"features":[],"grantTypes":[],"logout":[],"requestObjects":{"byValue":false},"responseModes":[],"responseTypes":[],"subjectTypes":["public"],"tokenEndpointAuthMethods":[],"version":2}'
    );
  });

  it.each<[OidcSurfaceFeature, string]>([
    ['client_jwks_uri', 'client_jwks_uri_unavailable'],
    ['request_uri_https', 'request_uri_unavailable'],
    ['par', 'par_unavailable'],
    ['request_object_encryption', 'request_object_encryption_unavailable'],
    ['mtls', 'mtls_unavailable'],
    ['pairwise_subject', 'pairwise_subject_unavailable'],
    ['token_encryption', 'token_encryption_unavailable'],
    ['logout_propagation', 'logout_propagation_unavailable'],
    ['dpop', 'dpop_unavailable'],
    ['dynamic_registration', 'dynamic_registration_unavailable'],
  ])('refuses the unlisted feature %s with %s and allows it once listed', (feature, code) => {
    expect(surfaceRefusal(envOf(surface()), feature)).toBe(code);
    expect(surfaceRefusal(envOf(surface({ features: [feature] })), feature)).toBeNull();
  });

  it('a listed feature does not unmount another', () => {
    expect(surfaceRefusal(envOf(surface({ features: ['par'] })), 'dpop')).toBe('dpop_unavailable');
  });

  it('answers membership per kind from the declared lists', () => {
    const env = envOf(
      surface({
        endpoints: ['discovery'],
        grantTypes: ['authorization_code'],
        responseTypes: ['code'],
        responseModes: ['query'],
        subjectTypes: ['public'],
        tokenEndpointAuthMethods: ['private_key_jwt'],
      })
    );
    expect(surfaceAllows(env, 'endpoint', 'discovery')).toBe(true);
    expect(surfaceAllows(env, 'endpoint', 'token')).toBe(false);
    expect(surfaceAllows(env, 'grant', 'authorization_code')).toBe(true);
    expect(surfaceAllows(env, 'grant', 'refresh_token')).toBe(false);
    expect(surfaceAllows(env, 'responseType', 'code')).toBe(true);
    expect(surfaceAllows(env, 'responseType', 'id_token')).toBe(false);
    expect(surfaceAllows(env, 'responseMode', 'query')).toBe(true);
    expect(surfaceAllows(env, 'responseMode', 'form_post')).toBe(false);
    expect(surfaceAllows(env, 'subjectType', 'public')).toBe(true);
    expect(surfaceAllows(env, 'subjectType', 'pairwise')).toBe(false);
    expect(surfaceAllows(env, 'authMethod', 'private_key_jwt')).toBe(true);
    expect(surfaceAllows(env, 'authMethod', 'none')).toBe(false);
  });

  it.each([
    ['version 1 shape', { version: 1, unmounted: [] }],
    ['unknown version', { ...surface(), version: 3 }],
    ['unknown endpoint', surface({ endpoints: ['nope' as never] })],
    ['unknown feature', surface({ features: ['nope' as never] })],
    ['unknown grant type', surface({ grantTypes: ['nope'] })],
    ['unknown response type', surface({ responseTypes: ['nope'] })],
    ['unknown response mode', surface({ responseModes: ['nope'] })],
    ['unknown subject type', surface({ subjectTypes: ['nope' as never] })],
    ['unknown auth method', surface({ tokenEndpointAuthMethods: ['nope'] })],
    ['unknown logout member', surface({ logout: ['nope' as never] })],
    ['list not an array', { ...surface(), features: 'dpop' }],
    ['missing requestObjects', { ...surface(), requestObjects: undefined }],
    ['requestObjects.byValue not boolean', { ...surface(), requestObjects: { byValue: 1 } }],
    ['null', null],
    ['string', 'full'],
    ['pairwise without pairwise_subject', surface({ subjectTypes: ['public', 'pairwise'] })],
    ['tls_client_auth without mtls', surface({ tokenEndpointAuthMethods: ['tls_client_auth'] })],
    [
      'self_signed_tls_client_auth without mtls',
      surface({ tokenEndpointAuthMethods: ['self_signed_tls_client_auth'] }),
    ],
    ['frontchannel logout without logout_propagation', surface({ logout: ['frontchannel'] })],
    ['backchannel logout without logout_propagation', surface({ logout: ['backchannel'] })],
    [
      'check_session endpoint without logout_propagation',
      surface({ endpoints: ['discovery', 'check_session'] }),
    ],
    ['par endpoint without par', surface({ endpoints: ['discovery', 'par'] })],
    [
      'registration endpoint without dynamic_registration',
      surface({ endpoints: ['discovery', 'registration'] }),
    ],
    [
      'token exchange grant without token_exchange',
      surface({ grantTypes: ['urn:ietf:params:oauth:grant-type:token-exchange'] }),
    ],
  ])('a malformed declared surface (%s) never throws and fails closed', (_name, declared) => {
    const env = envOf(declared);
    expect(protocolSurface(env)).toBe('malformed');
    expect(surfaceDigest(env)).toBe('invalid');
    expect(surfaceRefusal(env, 'client_jwks_uri')).toBe('client_jwks_uri_unavailable');
    expect(surfaceAllows(env, 'endpoint', 'discovery')).toBe(false);
  });

  it.each([
    ['pairwise', surface({ subjectTypes: ['pairwise'], features: ['pairwise_subject'] })],
    ['mtls', surface({ tokenEndpointAuthMethods: ['tls_client_auth'], features: ['mtls'] })],
    [
      'logout',
      surface({ logout: ['frontchannel', 'backchannel'], features: ['logout_propagation'] }),
    ],
    [
      'check_session',
      surface({ endpoints: ['discovery', 'check_session'], features: ['logout_propagation'] }),
    ],
    ['par', surface({ endpoints: ['discovery', 'par'], features: ['par'] })],
    [
      'registration',
      surface({ endpoints: ['discovery', 'registration'], features: ['dynamic_registration'] }),
    ],
    [
      'token exchange',
      surface({
        grantTypes: ['urn:ietf:params:oauth:grant-type:token-exchange'],
        features: ['token_exchange'],
      }),
    ],
  ])('a declaration with the backing feature (%s) parses', (_name, declared) => {
    expect(protocolSurface(envOf(declared))).toEqual(declared);
  });

  it('parses a declared surface once: a malformed one is reported once, not per request', () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const env = envOf({ version: 3 });
    for (let request = 0; request < 3; request += 1) {
      surfaceDigest(env);
      surfaceRefusal(env, 'client_jwks_uri');
      surfaceAllows(env, 'endpoint', 'jwks');
    }
    const reports = errors.mock.calls.filter((call) =>
      String(call[0]).includes('OIDC_PROTOCOL_SURFACE')
    );
    expect(reports).toHaveLength(1);
    errors.mockRestore();
  });
});
