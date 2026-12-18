import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchAwsDiscovery, isAwsDiscoveryRoute } from '../aws-discovery';
import { clearDiscoveryMetadataCache } from '../discovery';
import type { Env } from '@authrim/ar-lib-core/types/env';
import type { OidcProtocolSurface } from '@authrim/ar-lib-core';
import { clearNativeSSOConfigCache } from '@authrim/ar-lib-core';
import { generateKeySet } from '@authrim/ar-lib-core/utils/keys';
import type { JWK } from 'jose';

const SURFACE: OidcProtocolSurface = {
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
};

const ORIGIN = 'https://issuer.example.com';
let publicKey: JWK;

const context = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

function awsEnv(overrides: Partial<Env> = {}) {
  const check = vi.fn(async () => ({ allowed: true, remaining: 5, resetAt: 1_900_000_000 }));
  const getPublicKeys = vi.fn(async () => ({ keys: [publicKey], revision: '1', digest: 'd' }));
  const env = {
    ISSUER_URL: ORIGIN,
    RUNTIME_DATA_PORTS: {
      resolveTenant: async (tenantId: string) => ({
        runtimeKind: 'portable',
        tenantId,
        coreDb: {},
        route: { allocationScope: 'shared_pool' },
      }),
    } as unknown as Env['RUNTIME_DATA_PORTS'],
    OIDC_PROTOCOL_SURFACE: SURFACE,
    KEY_RUNTIME_PORTS: { getPublicKeys } as unknown as Env['KEY_RUNTIME_PORTS'],
    AUTH_RUNTIME_PORTS: { rateLimit: { check } } as unknown as Env['AUTH_RUNTIME_PORTS'],
    ...overrides,
  } as Env;
  return { env, check, getPublicKeys };
}

function get(path: string, init: RequestInit = {}) {
  return new Request(`${ORIGIN}${path}`, init);
}

const fetchSpy = vi.fn(() => {
  throw new Error('outbound fetch is not allowed');
});

beforeAll(async () => {
  publicKey = {
    ...(await generateKeySet('aws-key', 2048)).publicJWK,
    alg: 'RS256',
    use: 'sig',
  };
});

beforeEach(() => {
  clearDiscoveryMetadataCache();
  clearNativeSSOConfigCache();
  fetchSpy.mockClear();
  vi.stubGlobal('fetch', fetchSpy);
});

afterEach(() => {
  vi.unstubAllGlobals();
  expect(fetchSpy).not.toHaveBeenCalled();
});

describe('AWS discovery mount: routes', () => {
  const PATHS = [
    '/.well-known/openid-configuration',
    '/.well-known/oauth-authorization-server',
    '/.well-known/jwks.json',
    '/.well-known/webfinger',
  ];

  it.each(PATHS)('allows GET and the preflight of %s', (path) => {
    expect(isAwsDiscoveryRoute('GET', path)).toBe(true);
    expect(isAwsDiscoveryRoute('OPTIONS', path)).toBe(true);
    expect(isAwsDiscoveryRoute('POST', path)).toBe(false);
  });

  it.each([
    ['GET', '/api/health'],
    ['GET', '/health/live'],
    ['GET', '/health/ready'],
    ['GET', '/.well-known/passkey-endpoints'],
    ['GET', '/.well-known/webauthn'],
    ['GET', '/.well-known/oauth-authorization-server/oauth/admin-agent'],
    ['GET', '/.well-known/oauth-protected-resource/mcp'],
    ['GET', '/.well-known/jwks.json/extra'],
    ['GET', '/.well-known/JWKS.json'],
    ['GET', '/'],
    ['OPTIONS', '/health/ready'],
    ['POST', '/.well-known/jwks.json'],
    ['DELETE', '/.well-known/openid-configuration'],
  ])('answers 404 for %s %s without reaching the app', async (method, path) => {
    const { env, check, getPublicKeys } = awsEnv();
    const response = await fetchAwsDiscovery(get(path, { method }), env, context);
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'not_found' });
    expect(check).not.toHaveBeenCalled();
    expect(getPublicKeys).not.toHaveBeenCalled();
  });

  it('serves the filtered discovery document through the real handler', async () => {
    const { env } = awsEnv();
    const response = await fetchAwsDiscovery(
      get('/.well-known/openid-configuration'),
      env,
      context
    );
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(body.issuer).toBe(ORIGIN);
    expect(body.jwks_uri).toBe(`${ORIGIN}/.well-known/jwks.json`);
    expect(body).not.toHaveProperty('authorization_endpoint');
    expect(body).not.toHaveProperty('token_endpoint');
    expect(body.id_token_signing_alg_values_supported).toEqual(['RS256']);
  });

  it('lists refresh, revocation and introspection where the surface mounts them', async () => {
    const lifecycle: OidcProtocolSurface = {
      version: 2,
      endpoints: [
        'discovery',
        'jwks',
        'webfinger',
        'authorization',
        'token',
        'userinfo',
        'end_session',
        'revocation',
        'introspection',
      ],
      grantTypes: ['authorization_code', 'refresh_token'],
      responseTypes: ['code'],
      responseModes: ['query', 'form_post'],
      subjectTypes: ['public'],
      tokenEndpointAuthMethods: [
        'client_secret_basic',
        'client_secret_post',
        'client_secret_jwt',
        'private_key_jwt',
        'none',
      ],
      requestObjects: { byValue: true },
      logout: ['rp_initiated'],
      features: ['dpop', 'resource_indicators'],
    };
    const { env } = awsEnv({ OIDC_PROTOCOL_SURFACE: lifecycle });
    const response = await fetchAwsDiscovery(
      get('/.well-known/openid-configuration'),
      env,
      context
    );
    expect(response.status).toBe(200);
    const body = await response.json<Record<string, unknown>>();
    expect(body.grant_types_supported).toEqual(['authorization_code', 'refresh_token']);
    expect(body.scopes_supported).toContain('offline_access');
    expect(body.revocation_endpoint).toBe(`${ORIGIN}/revoke`);
    expect(body.introspection_endpoint).toBe(`${ORIGIN}/introspect`);
    expect(body.token_endpoint_auth_methods_supported).toEqual([
      'client_secret_basic',
      'client_secret_post',
      'private_key_jwt',
      'none',
    ]);
    // The document names no method list for these two endpoints, and the filter never adds one.
    expect(body).not.toHaveProperty('revocation_endpoint_auth_methods_supported');
    expect(body).not.toHaveProperty('introspection_endpoint_auth_methods_supported');
    for (const member of [
      'pushed_authorization_request_endpoint',
      'registration_endpoint',
      'device_authorization_endpoint',
      'backchannel_authentication_endpoint',
      'check_session_iframe',
    ])
      expect(body, member).not.toHaveProperty(member);
  });

  it('serves the same document on the OAuth metadata path', async () => {
    const { env } = awsEnv();
    const response = await fetchAwsDiscovery(
      get('/.well-known/oauth-authorization-server'),
      env,
      context
    );
    expect(response.status).toBe(200);
    expect((await response.json<{ issuer: string }>()).issuer).toBe(ORIGIN);
  });

  it('serves the key set from the port', async () => {
    const { env, getPublicKeys } = awsEnv();
    const response = await fetchAwsDiscovery(get('/.well-known/jwks.json'), env, context);
    expect(response.status).toBe(200);
    expect(getPublicKeys).toHaveBeenCalledWith({ tenantId: 'default', set: 'oidc' });
    expect((await response.json<{ keys: JWK[] }>()).keys.map((key) => key.kid)).toEqual([
      'aws-key',
    ]);
  });

  it('serves WebFinger with the configured issuer', async () => {
    const { env } = awsEnv();
    const resource = encodeURIComponent(`${ORIGIN}`);
    const response = await fetchAwsDiscovery(
      get(
        `/.well-known/webfinger?resource=${resource}&rel=http://openid.net/specs/connect/1.0/issuer`
      ),
      env,
      context
    );
    expect(response.status).toBe(200);
    expect(JSON.stringify(await response.json())).toContain(ORIGIN);
  });

  it('answers the CORS preflight of an allowed path like the Cloudflare app', async () => {
    const { env } = awsEnv();
    const response = await fetchAwsDiscovery(
      get('/.well-known/jwks.json', {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://rp.example.org',
          'Access-Control-Request-Method': 'GET',
        },
      }),
      env,
      context
    );
    expect(response.status).toBe(204);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toContain('GET');
  });
});

describe('AWS discovery mount: refusals and rate limit', () => {
  it('counts every request through the rate limit port', async () => {
    const { env, check } = awsEnv();
    await fetchAwsDiscovery(get('/.well-known/jwks.json'), env, context);
    expect(check).toHaveBeenCalledTimes(1);
    const input = (check.mock.calls[0] as unknown[])[0] as Record<string, unknown>;
    expect(input.maxRequests).toBeGreaterThan(0);
    expect(input.windowSeconds).toBeGreaterThan(0);
  });

  it('answers 429 when the port denies the request, before any handler runs', async () => {
    const { env, check, getPublicKeys } = awsEnv();
    check.mockResolvedValue({ allowed: false, remaining: 0, resetAt: 4_000_000_000 });
    const response = await fetchAwsDiscovery(get('/.well-known/jwks.json'), env, context);
    expect(response.status).toBe(429);
    expect(getPublicKeys).not.toHaveBeenCalled();
  });

  it('answers 503 when the rate limit port throws', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, getPublicKeys, check } = awsEnv();
    check.mockRejectedValue(new Error('limiter down'));
    const response = await fetchAwsDiscovery(get('/.well-known/jwks.json'), env, context);
    expect(response.status).toBe(503);
    expect(getPublicKeys).not.toHaveBeenCalled();
  });

  it('answers 503 when the sign-in ports have no rate limit member', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, getPublicKeys } = awsEnv({
      AUTH_RUNTIME_PORTS: {} as unknown as Env['AUTH_RUNTIME_PORTS'],
    });
    const response = await fetchAwsDiscovery(get('/.well-known/jwks.json'), env, context);
    expect(response.status).toBe(503);
    expect(getPublicKeys).not.toHaveBeenCalled();
  });

  it.each([
    ['KEY_RUNTIME_PORTS', 'key_runtime_ports_unavailable'],
    ['AUTH_RUNTIME_PORTS', 'auth_runtime_ports_unavailable'],
    ['OIDC_PROTOCOL_SURFACE', 'oidc_protocol_surface_required'],
  ] as const)(
    'answers 503 without %s and never uses the Cloudflare paths',
    async (missing, reason) => {
      const { env } = awsEnv({
        PUBLIC_JWK_JSON: JSON.stringify(publicKey),
        [missing]: undefined,
      });
      for (const path of ['/.well-known/jwks.json', '/.well-known/openid-configuration']) {
        const response = await fetchAwsDiscovery(get(path), env, context);
        expect(response.status).toBe(503);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({
          error: 'temporarily_unavailable',
          error_description: reason,
        });
      }
    }
  );

  it('answers 503 for a malformed surface on discovery', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env } = awsEnv({
      OIDC_PROTOCOL_SURFACE: { version: 3 } as unknown as OidcProtocolSurface,
    });
    const response = await fetchAwsDiscovery(
      get('/.well-known/openid-configuration'),
      env,
      context
    );
    expect(response.status).toBe(503);
    expect((await response.json<{ error_description: string }>()).error_description).toBe(
      'oidc_protocol_surface_invalid'
    );
  });

  const ALL_PATHS = [
    '/.well-known/openid-configuration',
    '/.well-known/oauth-authorization-server',
    '/.well-known/jwks.json',
    '/.well-known/webfinger',
  ];

  it('answers 503 for a malformed surface on every route, uncached', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, check, getPublicKeys } = awsEnv({
      OIDC_PROTOCOL_SURFACE: { version: 3 } as unknown as OidcProtocolSurface,
    });
    for (const path of ALL_PATHS) {
      const response = await fetchAwsDiscovery(get(path), env, context);
      expect(response.status, path).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: 'temporarily_unavailable',
        error_description: 'oidc_protocol_surface_invalid',
      });
    }
    expect(check).not.toHaveBeenCalled();
    expect(getPublicKeys).not.toHaveBeenCalled();
  });

  it('answers 404 on every route when the surface declares no endpoint', async () => {
    const { env, check, getPublicKeys } = awsEnv({
      OIDC_PROTOCOL_SURFACE: { ...SURFACE, endpoints: [] },
    });
    for (const path of ALL_PATHS) {
      const response = await fetchAwsDiscovery(get(path), env, context);
      expect(response.status, path).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
    expect(check).not.toHaveBeenCalled();
    expect(getPublicKeys).not.toHaveBeenCalled();
  });

  it.each([
    ['discovery', ['/.well-known/openid-configuration', '/.well-known/oauth-authorization-server']],
    ['jwks', ['/.well-known/jwks.json']],
    ['webfinger', ['/.well-known/webfinger']],
  ] as const)('serves only the routes of the declared %s endpoint', async (endpoint, served) => {
    const { env } = awsEnv({
      OIDC_PROTOCOL_SURFACE: { ...SURFACE, endpoints: [endpoint] },
    });
    for (const path of ALL_PATHS) {
      const response = await fetchAwsDiscovery(get(path), env, context);
      if ((served as readonly string[]).includes(path)) {
        expect(response.status, path).not.toBe(404);
      } else {
        expect(response.status, path).toBe(404);
        expect(await response.json()).toEqual({ error: 'not_found' });
      }
    }
  });

  it('answers 503 on discovery and JWKS when the key port has no keys', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, getPublicKeys } = awsEnv();
    getPublicKeys.mockResolvedValue({ keys: [], revision: '1', digest: 'd' });
    for (const path of ['/.well-known/jwks.json', '/.well-known/openid-configuration']) {
      const response = await fetchAwsDiscovery(get(path), env, context);
      expect(response.status).toBe(503);
      expect((await response.json<{ error_description: string }>()).error_description).toBe(
        'signing_keys_unavailable'
      );
    }
  });
});
