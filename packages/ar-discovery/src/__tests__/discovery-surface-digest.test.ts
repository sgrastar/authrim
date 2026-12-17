/**
 * A0 plumbing: the protocol surface digest keys the discovery cache. The metadata is the same
 * byte for byte (A0 changes no discovery output); only the cache key differs per surface.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { clearDiscoveryMetadataCache, discoveryHandler } from '../discovery';
import type { Env } from '@authrim/ar-lib-core/types/env';
import { clearNativeSSOConfigCache } from '@authrim/ar-lib-core';

function env(extra: Partial<Env> = {}) {
  const put = vi.fn(async () => undefined);
  return {
    put,
    env: {
      ISSUER_URL: 'https://test.example.com',
      ACCESS_TOKEN_EXPIRY: '3600',
      AUTH_CODE_EXPIRY: '600',
      STATE_EXPIRY: '600',
      NONCE_EXPIRY: '600',
      PRIVATE_KEY_PEM: 'test-key',
      KEY_ID: 'test-kid',
      PUBLIC_JWK_JSON: JSON.stringify({ kty: 'RSA', kid: 'test-kid', n: 'n', e: 'AQAB' }),
      AUTHRIM_CONFIG: { get: vi.fn(async () => null), put } as unknown as KVNamespace,
      ...extra,
    } as Env,
  };
}

async function discover(target: Env) {
  const app = new Hono<{ Bindings: Env }>();
  app.get('/.well-known/openid-configuration', discoveryHandler);
  const response = await app.request('/.well-known/openid-configuration', {}, target);
  expect(response.status).toBe(200);
  return response.text();
}

beforeEach(() => {
  clearDiscoveryMetadataCache();
  clearNativeSSOConfigCache();
});

describe('discovery surface digest (A0)', () => {
  it('keys the cache by the surface while the metadata stays byte-identical', async () => {
    const full = env();
    const bodyFull = await discover(full.env);
    clearDiscoveryMetadataCache();
    const restricted = env({
      // A surface that mounts everything the metadata advertises: the document stays the same.
      OIDC_PROTOCOL_SURFACE: {
        version: 2,
        endpoints: [
          'discovery',
          'jwks',
          'webfinger',
          'authorization',
          'token',
          'userinfo',
          'end_session',
          'introspection',
          'revocation',
          'par',
          'registration',
          'device_authorization',
          'backchannel_authentication',
          'check_session',
        ],
        grantTypes: [
          'authorization_code',
          'refresh_token',
          'implicit',
          'client_credentials',
          'urn:ietf:params:oauth:grant-type:device_code',
          'urn:openid:params:grant-type:ciba',
          'urn:ietf:params:oauth:grant-type:token-exchange',
          'urn:ietf:params:oauth:grant-type:jwt-bearer',
        ],
        responseTypes: [
          'code',
          'id_token',
          'id_token token',
          'code id_token',
          'code token',
          'code id_token token',
          'none',
        ],
        responseModes: [
          'query',
          'fragment',
          'form_post',
          'query.jwt',
          'fragment.jwt',
          'form_post.jwt',
          'jwt',
        ],
        subjectTypes: ['public', 'pairwise'],
        tokenEndpointAuthMethods: [
          'client_secret_basic',
          'client_secret_post',
          'private_key_jwt',
          'none',
        ],
        requestObjects: { byValue: true },
        logout: ['rp_initiated', 'frontchannel', 'backchannel'],
        features: [
          'client_jwks_uri',
          'request_uri_https',
          'par',
          'request_object_encryption',
          'mtls',
          'pairwise_subject',
          'token_encryption',
          'logout_propagation',
          'dpop',
          'claims_parameter',
          'native_sso',
          'token_exchange',
          'dynamic_registration',
        ],
      },
    });
    const bodyRestricted = await discover(restricted.env);
    expect(bodyRestricted).toBe(bodyFull);
    await vi.waitFor(() => {
      expect(full.put.mock.calls.length).toBeGreaterThan(1);
      expect(restricted.put.mock.calls.length).toBeGreaterThan(1);
    });
    const discoveryKey = (put: typeof full.put) =>
      put.mock.calls
        .map((call) => (call as unknown[])[0] as string)
        .find((key) => key.includes('discovery'));
    expect(discoveryKey(full.put)).toBeDefined();
    expect(discoveryKey(restricted.put)).toBeDefined();
    expect(discoveryKey(restricted.put)).not.toBe(discoveryKey(full.put));
  });

  it('refuses to serve a document for a malformed surface (503, never cached)', async () => {
    const malformed = env({
      OIDC_PROTOCOL_SURFACE: { version: 9 } as unknown as Env['OIDC_PROTOCOL_SURFACE'],
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const app = new Hono<{ Bindings: Env }>();
    app.get('/.well-known/openid-configuration', discoveryHandler);
    const response = await app.request('/.well-known/openid-configuration', {}, malformed.env);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'oidc_protocol_surface_invalid',
    });
    expect(malformed.put).not.toHaveBeenCalled();
  });
});
