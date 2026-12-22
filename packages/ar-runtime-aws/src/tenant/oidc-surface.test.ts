// The protocol surface each stage of the AWS runtime mounts: well formed for the shared reader, and
// its endpoints exactly the routes the runtime serves for a tenant.
import { describe, expect, it } from 'vitest';
import { isAwsDiscoveryRoute } from '@authrim/ar-discovery/aws-discovery';
import { isAwsTokenManagementRoute } from '@authrim/ar-management/aws-token-management';
import { protocolSurface } from '@authrim/ar-lib-core/utils/protocol-surface';
import { AWS_RUNTIME_STAGE, AWS_RUNTIME_STAGES } from '../stage';
import {
  AWS_OIDC_SURFACE_BY_STAGE,
  awsOidcSurface,
  OIDC_PROTOCOL_SURFACE_INVALID,
} from './oidc-surface';

const ROUTES_OF_ENDPOINT: Record<string, readonly string[]> = {
  discovery: ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server'],
  jwks: ['/.well-known/jwks.json'],
  webfinger: ['/.well-known/webfinger'],
};

describe('the AWS protocol surface', () => {
  it('is well formed for the shared reader at the current stage', () => {
    const surface = awsOidcSurface();
    expect(protocolSurface({ OIDC_PROTOCOL_SURFACE: surface })).toBe(surface);
    expect(Object.isFrozen(surface)).toBe(true);
    expect(awsOidcSurface(AWS_RUNTIME_STAGE)).toBe(surface);
  });

  it('mounts the metadata endpoints only, and nothing that issues or accepts tokens', () => {
    const surface = awsOidcSurface('A');
    // The login UI's public reads (B1) and the enrolment link (B2) are no protocol endpoints.
    expect(awsOidcSurface('B1')).toBe(surface);
    expect(awsOidcSurface('B2')).toBe(surface);
    expect([...surface.endpoints].sort()).toEqual(['discovery', 'jwks', 'webfinger']);
    expect(surface.grantTypes).toEqual([]);
    expect(surface.responseTypes).toEqual([]);
    expect(surface.responseModes).toEqual([]);
    expect(surface.tokenEndpointAuthMethods).toEqual([]);
    expect(surface.logout).toEqual([]);
    expect(surface.features).toEqual([]);
    expect(surface.requestObjects).toEqual({ byValue: false });
    expect(surface.subjectTypes).toEqual(['public']);
  });

  it('declares exactly the routes the runtime serves for the tenant', () => {
    const surface = awsOidcSurface('A');
    for (const endpoint of surface.endpoints)
      for (const path of ROUTES_OF_ENDPOINT[endpoint] ?? ['unknown'])
        expect(isAwsDiscoveryRoute('GET', path)).toBe(true);
    for (const path of ['/authorize', '/token', '/userinfo', '/par', '/logout', '/register'])
      expect(isAwsDiscoveryRoute('GET', path)).toBe(false);
  });

  it('mounts code sign-in with PKCE, without refresh tokens or any refused feature', () => {
    const surface = awsOidcSurface('C');
    expect(protocolSurface({ OIDC_PROTOCOL_SURFACE: surface })).toBe(surface);
    expect([...surface.endpoints].sort()).toEqual(
      ['authorization', 'discovery', 'end_session', 'jwks', 'token', 'userinfo', 'webfinger'].sort()
    );
    expect(surface.grantTypes).toEqual(['authorization_code']);
    expect(surface.responseTypes).toEqual(['code']);
    expect([...surface.responseModes].sort()).toEqual(['form_post', 'query']);
    expect(surface.subjectTypes).toEqual(['public']);
    expect(surface.requestObjects).toEqual({ byValue: true });
    expect(surface.logout).toEqual(['rp_initiated']);
    expect([...surface.tokenEndpointAuthMethods].sort()).toEqual(
      [
        'client_secret_basic',
        'client_secret_jwt',
        'client_secret_post',
        'none',
        'private_key_jwt',
      ].sort()
    );
    for (const refused of [
      'par',
      'request_uri_https',
      'request_object_encryption',
      'client_jwks_uri',
      'mtls',
      'pairwise_subject',
      'token_encryption',
      'logout_propagation',
      'prompt_create',
      'claims_parameter',
      'native_sso',
      'rar',
      'id_jag',
      'token_exchange',
      'dynamic_registration',
    ] as const) {
      expect(surface.features).not.toContain(refused);
    }
    expect(surface.grantTypes).not.toContain('refresh_token');
    expect(Object.isFrozen(surface.endpoints)).toBe(true);
  });

  it('mounts the token lifecycle on top of code sign-in: refresh, revocation, introspection', () => {
    const code = awsOidcSurface('C');
    const surface = awsOidcSurface('D');
    expect(protocolSurface({ OIDC_PROTOCOL_SURFACE: surface })).toBe(surface);
    expect(Object.isFrozen(surface)).toBe(true);
    expect(Object.isFrozen(surface.endpoints)).toBe(true);
    expect([...surface.endpoints].sort()).toEqual(
      [...code.endpoints, 'introspection', 'revocation'].sort()
    );
    // offline_access is honoured only where the refresh grant is mounted.
    expect(surface.grantTypes).toEqual(['authorization_code', 'refresh_token']);
    for (const member of [
      'responseTypes',
      'responseModes',
      'subjectTypes',
      'tokenEndpointAuthMethods',
      'logout',
    ] as const) {
      expect(surface[member], member).toEqual(code[member]);
    }
    expect(surface.features).toEqual([...code.features, 'prompt_create']);
    expect(surface.requestObjects).toEqual(code.requestObjects);
    // The code sign-in row itself is unchanged.
    expect(code.grantTypes).toEqual(['authorization_code']);
    expect(code.endpoints).not.toContain('revocation');
    expect(code.endpoints).not.toContain('introspection');
    // The two new endpoints are the token management mount's routes (with the batch form).
    for (const path of ['/revoke', '/revoke/batch', '/introspect'])
      expect(isAwsTokenManagementRoute('POST', path), path).toBe(true);
  });

  it('refuses a stage without a row', () => {
    for (const stage of AWS_RUNTIME_STAGES) {
      if (AWS_OIDC_SURFACE_BY_STAGE[stage]) continue;
      expect(() => awsOidcSurface(stage)).toThrow(OIDC_PROTOCOL_SURFACE_INVALID);
    }
    // Every stage has one now; a value that is not a stage has none.
    expect(AWS_RUNTIME_STAGES.every((stage) => AWS_OIDC_SURFACE_BY_STAGE[stage])).toBe(true);
    expect(() => awsOidcSurface('E' as never)).toThrow(OIDC_PROTOCOL_SURFACE_INVALID);
  });
});
