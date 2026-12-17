// A client registered for what the declared protocol surface does not mount is refused at the
// authorization endpoint; a runtime without a declared surface refuses none.
import { describe, expect, it } from 'vitest';
import type { OidcProtocolSurface } from '@authrim/ar-lib-core';
import { refuseClientBeyondSurface } from './authorize-surface';

const CODE_SIGN_IN: OidcProtocolSurface = {
  version: 2,
  endpoints: ['discovery', 'jwks', 'authorization', 'token', 'userinfo'],
  grantTypes: ['authorization_code'],
  responseTypes: ['code'],
  responseModes: ['query', 'form_post'],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: ['client_secret_basic'],
  requestObjects: { byValue: true },
  logout: ['rp_initiated'],
  features: [],
};

const declared = (surface: unknown) => ({ OIDC_PROTOCOL_SURFACE: surface as OidcProtocolSurface });

describe('refuseClientBeyondSurface', () => {
  it('refuses nothing without a declared surface', () => {
    expect(
      refuseClientBeyondSurface(
        {},
        { subject_type: 'pairwise', id_token_encrypted_response_alg: 'RSA-OAEP' }
      )
    ).toBeNull();
  });

  it('admits a public client without encryption', () => {
    expect(refuseClientBeyondSurface(declared(CODE_SIGN_IN), { subject_type: 'public' })).toBe(
      null
    );
    expect(refuseClientBeyondSurface(declared(CODE_SIGN_IN), {})).toBeNull();
  });

  it('refuses a pairwise client where pairwise subjects are unmounted', () => {
    expect(refuseClientBeyondSurface(declared(CODE_SIGN_IN), { subject_type: 'pairwise' })).toBe(
      'pairwise_subject_unavailable'
    );
  });

  it.each([
    'id_token_encrypted_response_alg',
    'userinfo_encrypted_response_alg',
    'authorization_encrypted_response_alg',
  ])('refuses a client registered for %s where encryption is unmounted', (field) => {
    expect(refuseClientBeyondSurface(declared(CODE_SIGN_IN), { [field]: 'RSA-OAEP' })).toBe(
      'token_encryption_unavailable'
    );
  });

  it('refuses a client registered for logout propagation where it is unmounted', () => {
    for (const client of [
      { backchannel_logout_uri: 'https://rp.example/bc' },
      { frontchannel_logout_uri: 'https://rp.example/fc' },
      { logout_webhook_uri: 'https://rp.example/hook' },
    ])
      expect(refuseClientBeyondSurface(declared(CODE_SIGN_IN), client)).toBe(
        'logout_propagation_unavailable'
      );
    expect(
      refuseClientBeyondSurface(declared({ ...CODE_SIGN_IN, features: ['logout_propagation'] }), {
        backchannel_logout_uri: 'https://rp.example/bc',
      })
    ).toBeNull();
    expect(
      refuseClientBeyondSurface({}, { backchannel_logout_uri: 'https://rp.example/bc' })
    ).toBeNull();
    expect(
      refuseClientBeyondSurface(declared(CODE_SIGN_IN), { backchannel_logout_uri: null })
    ).toBeNull();
  });

  it('admits them where the surface mounts them', () => {
    const wide = {
      ...CODE_SIGN_IN,
      subjectTypes: ['public', 'pairwise'],
      features: ['pairwise_subject', 'token_encryption'],
    };
    expect(
      refuseClientBeyondSurface(declared(wide), {
        subject_type: 'pairwise',
        id_token_encrypted_response_alg: 'RSA-OAEP',
      })
    ).toBeNull();
  });

  it('refuses both under a malformed surface', () => {
    const malformed = declared({ version: 1 });
    expect(refuseClientBeyondSurface(malformed, { subject_type: 'pairwise' })).not.toBeNull();
    expect(
      refuseClientBeyondSurface(malformed, { userinfo_encrypted_response_alg: 'RSA-OAEP' })
    ).not.toBeNull();
    expect(refuseClientBeyondSurface(malformed, {})).toBeNull();
  });
});
