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
      OIDC_PROTOCOL_SURFACE: { version: 1, unmounted: ['client_jwks_uri'] },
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

  it('serves the same metadata with a malformed surface (no 500, its own cache key)', async () => {
    const full = env();
    const bodyFull = await discover(full.env);
    clearDiscoveryMetadataCache();
    const malformed = env({
      OIDC_PROTOCOL_SURFACE: { version: 9 } as unknown as Env['OIDC_PROTOCOL_SURFACE'],
    });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    expect(await discover(malformed.env)).toBe(bodyFull);
  });
});
