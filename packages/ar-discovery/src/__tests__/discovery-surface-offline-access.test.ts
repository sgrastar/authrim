// offline_access asks for a refresh token: a surface that mounts no refresh grant does not
// advertise it, and a surface (or no surface) that does keeps it.
import { beforeEach, describe, expect, it } from 'vitest';
import type { OIDCProviderMetadata, OidcProtocolSurface } from '@authrim/ar-lib-core';
import { applySurfaceToDiscovery } from '../discovery-surface';

const CODE_SIGN_IN: OidcProtocolSurface = {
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

let metadata: OIDCProviderMetadata;

beforeEach(() => {
  metadata = {
    issuer: 'https://id.example.test',
    scopes_supported: ['openid', 'profile', 'email', 'offline_access'],
    grant_types_supported: [
      'authorization_code',
      'refresh_token',
      'urn:ietf:params:oauth:grant-type:token-exchange',
    ],
    check_session_iframe: 'https://id.example.test/session/check',
    end_session_endpoint: 'https://id.example.test/logout',
    backchannel_logout_supported: true,
    frontchannel_logout_supported: true,
  } as unknown as OIDCProviderMetadata;
});

describe('offline_access and the refresh grant on a surface', () => {
  it('advertises the code grant only and no offline_access where refresh is not mounted', () => {
    const served = applySurfaceToDiscovery(metadata, CODE_SIGN_IN) as unknown as Record<
      string,
      unknown
    >;
    expect(served.grant_types_supported).toEqual(['authorization_code']);
    expect(served.scopes_supported).toEqual(['openid', 'profile', 'email']);
    // Logout is RP-initiated only: no propagation and no session management iframe.
    expect(served.end_session_endpoint).toBe('https://id.example.test/logout');
    for (const member of [
      'check_session_iframe',
      'backchannel_logout_supported',
      'frontchannel_logout_supported',
    ]) {
      expect(served, member).not.toHaveProperty(member);
    }
    // The input document is not changed.
    expect(metadata.scopes_supported).toContain('offline_access');
  });

  it('keeps offline_access where the refresh grant is mounted', () => {
    const served = applySurfaceToDiscovery(metadata, {
      ...CODE_SIGN_IN,
      grantTypes: ['authorization_code', 'refresh_token'],
    }) as unknown as Record<string, unknown>;
    expect(served.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(served.scopes_supported).toEqual(['openid', 'profile', 'email', 'offline_access']);
  });
});

describe('the client authentication methods of revocation and introspection on a surface', () => {
  const LIFECYCLE: OidcProtocolSurface = {
    ...CODE_SIGN_IN,
    endpoints: [...CODE_SIGN_IN.endpoints, 'revocation', 'introspection'],
    grantTypes: ['authorization_code', 'refresh_token'],
    tokenEndpointAuthMethods: [
      'client_secret_basic',
      'client_secret_post',
      'client_secret_jwt',
      'private_key_jwt',
      'none',
    ],
  };
  const ALL_METHODS = [
    'client_secret_basic',
    'client_secret_post',
    'client_secret_jwt',
    'private_key_jwt',
    'tls_client_auth',
    'none',
  ];

  it('keeps only methods those endpoints accept: no client_secret_jwt, no public introspection', () => {
    const served = applySurfaceToDiscovery(
      {
        ...metadata,
        revocation_endpoint: 'https://id.example.test/revoke',
        introspection_endpoint: 'https://id.example.test/introspect',
        revocation_endpoint_auth_methods_supported: ALL_METHODS,
        introspection_endpoint_auth_methods_supported: ALL_METHODS,
      } as unknown as OIDCProviderMetadata,
      LIFECYCLE
    ) as unknown as Record<string, unknown>;
    expect(served.revocation_endpoint).toBe('https://id.example.test/revoke');
    expect(served.introspection_endpoint).toBe('https://id.example.test/introspect');
    expect(served.revocation_endpoint_auth_methods_supported).toEqual([
      'client_secret_basic',
      'client_secret_post',
      'private_key_jwt',
      'none',
    ]);
    expect(served.introspection_endpoint_auth_methods_supported).toEqual([
      'client_secret_basic',
      'client_secret_post',
      'private_key_jwt',
    ]);
  });

  it('adds no method list the document lacks, and drops both where the endpoints are unmounted', () => {
    const served = applySurfaceToDiscovery(
      {
        ...metadata,
        revocation_endpoint: 'https://id.example.test/revoke',
        introspection_endpoint: 'https://id.example.test/introspect',
      },
      LIFECYCLE
    ) as unknown as Record<string, unknown>;
    expect(served).not.toHaveProperty('revocation_endpoint_auth_methods_supported');
    expect(served).not.toHaveProperty('introspection_endpoint_auth_methods_supported');

    const withoutLifecycle = applySurfaceToDiscovery(
      {
        ...metadata,
        revocation_endpoint: 'https://id.example.test/revoke',
        introspection_endpoint: 'https://id.example.test/introspect',
        revocation_endpoint_auth_methods_supported: ALL_METHODS,
        introspection_endpoint_auth_methods_supported: ALL_METHODS,
      } as unknown as OIDCProviderMetadata,
      CODE_SIGN_IN
    ) as unknown as Record<string, unknown>;
    for (const member of [
      'revocation_endpoint',
      'introspection_endpoint',
      'revocation_endpoint_auth_methods_supported',
      'introspection_endpoint_auth_methods_supported',
    ])
      expect(withoutLifecycle, member).not.toHaveProperty(member);
  });
});
