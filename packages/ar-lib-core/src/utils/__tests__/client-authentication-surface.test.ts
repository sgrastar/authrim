// Client authentication that needs what a runtime's declared surface does not mount (a client
// certificate, keys fetched from a jwks_uri) is refused by name there, without any call; without
// a surface nothing changes.
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientMetadata } from '../../types/oidc';
import type { Env } from '../../types/env';
import type { OidcProtocolSurface } from '../../types/oidc-protocol-surface';
import {
  clientAuthenticationSurfaceRefusal,
  validateClientAssertion,
} from '../client-authentication';

const SURFACE: OidcProtocolSurface = {
  version: 2,
  endpoints: [
    'discovery',
    'jwks',
    'webfinger',
    'authorization',
    'token',
    'userinfo',
    'end_session',
  ],
  grantTypes: ['authorization_code'],
  responseTypes: ['code'],
  responseModes: ['query', 'form_post'],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: ['client_secret_basic', 'private_key_jwt', 'none'],
  requestObjects: { byValue: true },
  logout: ['rp_initiated'],
  features: ['dpop', 'resource_indicators'],
};

const withSurface = { OIDC_PROTOCOL_SURFACE: SURFACE } as unknown as Env;
const noSurface = {} as Env;

function client(overrides: Partial<ClientMetadata>): ClientMetadata {
  return { client_id: 'app-1', redirect_uris: [], ...overrides } as ClientMetadata;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('clientAuthenticationSurfaceRefusal', () => {
  it('names mutual TLS for a certificate method or certificate-bound tokens', () => {
    for (const app of [
      client({ token_endpoint_auth_method: 'tls_client_auth' }),
      client({ token_endpoint_auth_method: 'self_signed_tls_client_auth' }),
      client({
        token_endpoint_auth_method: 'client_secret_basic',
        tls_client_certificate_bound_access_tokens: true,
      }),
    ]) {
      expect(clientAuthenticationSurfaceRefusal(withSurface, app)).toBe('mtls_unavailable');
      expect(clientAuthenticationSurfaceRefusal(noSurface, app)).toBeNull();
    }
  });

  it('names the jwks_uri for private_key_jwt (or no method) with keys at a URI', () => {
    for (const method of ['private_key_jwt', undefined] as const) {
      const app = client({
        token_endpoint_auth_method: method,
        jwks_uri: 'https://rp.example.test/jwks.json',
      });
      expect(clientAuthenticationSurfaceRefusal(withSurface, app)).toBe(
        'client_jwks_uri_unavailable'
      );
      expect(clientAuthenticationSurfaceRefusal(noSurface, app)).toBeNull();
    }
  });

  it('admits inline keys, secrets and a jwks_uri the method never reads', () => {
    expect(
      clientAuthenticationSurfaceRefusal(
        withSurface,
        client({ token_endpoint_auth_method: 'private_key_jwt', jwks: { keys: [] } })
      )
    ).toBeNull();
    expect(
      clientAuthenticationSurfaceRefusal(
        withSurface,
        client({
          token_endpoint_auth_method: 'client_secret_basic',
          jwks_uri: 'https://rp.example.test/jwks.json',
        })
      )
    ).toBeNull();
  });
});

describe('validateClientAssertion with a jwks_uri', () => {
  const app = client({
    token_endpoint_auth_method: 'private_key_jwt',
    jwks_uri: 'https://rp.example.test/jwks.json',
  });

  it('refuses before any fetch where the surface does not mount the jwks_uri', async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const result = await validateClientAssertion('a.b.c', 'https://id.example.test/token', app, {
      replayProtection: { env: withSurface, tenantId: 'default' },
    });
    expect(result).toEqual({
      valid: false,
      error: 'invalid_client',
      error_description: 'client_jwks_uri_unavailable',
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('is not refused for it without a surface (the assertion is checked as before)', async () => {
    const result = await validateClientAssertion('a.b.c', 'https://id.example.test/token', app, {
      replayProtection: { env: noSurface, tenantId: 'default' },
    });
    expect(result.valid).toBe(false);
    expect(result.error_description).not.toBe('client_jwks_uri_unavailable');
  });
});
