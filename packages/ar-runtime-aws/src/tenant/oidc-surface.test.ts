// The protocol surface each stage of the AWS runtime mounts: well formed for the shared reader, and
// its endpoints exactly the routes the runtime serves for a tenant.
import { describe, expect, it } from 'vitest';
import { isAwsDiscoveryRoute } from '@authrim/ar-discovery/aws-discovery';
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
    // The login UI's public reads arrive at B1 without any protocol endpoint.
    expect(awsOidcSurface('B1')).toBe(surface);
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

  it('refuses a stage without a row', () => {
    for (const stage of AWS_RUNTIME_STAGES) {
      if (AWS_OIDC_SURFACE_BY_STAGE[stage]) continue;
      expect(() => awsOidcSurface(stage)).toThrow(OIDC_PROTOCOL_SURFACE_INVALID);
    }
  });
});
