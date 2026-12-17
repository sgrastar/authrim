import { readFileSync } from 'node:fs';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { clearDiscoveryMetadataCache, discoveryHandler } from '../discovery';
import type { Env } from '@authrim/ar-lib-core/types/env';
import { clearNativeSSOConfigCache } from '@authrim/ar-lib-core';
import type { OidcProtocolSurface } from '@authrim/ar-lib-core';
import { generateKeySet } from '@authrim/ar-lib-core/utils/keys';
import type { JWK } from 'jose';

const unfiltered = JSON.parse(
  readFileSync(new URL('./fixtures/discovery-unfiltered.json', import.meta.url), 'utf8')
) as Record<string, unknown>;

function baseEnv(extra: Partial<Env> = {}) {
  const put = vi.fn(async () => undefined);
  return {
    put,
    env: {
      ISSUER_URL: 'https://test.example.com',
      PUBLIC_JWK_JSON: JSON.stringify({ kty: 'RSA', kid: 'test-kid', n: 'n', e: 'AQAB' }),
      AUTHRIM_CONFIG: { get: vi.fn(async () => null), put } as unknown as KVNamespace,
      ...extra,
    } as Env,
  };
}

async function discover(target: Env) {
  const app = new Hono<{ Bindings: Env }>();
  app.get('/.well-known/openid-configuration', discoveryHandler);
  return app.request('/.well-known/openid-configuration', {}, target);
}

beforeEach(() => {
  clearDiscoveryMetadataCache();
  clearNativeSSOConfigCache();
});

describe('discovery without a surface', () => {
  it('serves the metadata exactly as it was before surfaces filtered it', async () => {
    const response = await discover(baseEnv().env);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(unfiltered);
  });
});

const SURFACE_A: OidcProtocolSurface = {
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

const SURFACE_WITH_AUTHORIZATION: OidcProtocolSurface = {
  version: 2,
  endpoints: ['discovery', 'jwks', 'webfinger', 'authorization', 'end_session'],
  grantTypes: ['authorization_code'],
  responseTypes: ['code'],
  responseModes: ['query', 'form_post'],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: ['none'],
  requestObjects: { byValue: false },
  logout: ['rp_initiated'],
  features: ['claims_parameter', 'resource_indicators'],
};

async function served(surface: OidcProtocolSurface) {
  const { env } = baseEnv({ OIDC_PROTOCOL_SURFACE: surface });
  const response = await discover(env);
  expect(response.status).toBe(200);
  return await response.json<Record<string, unknown>>();
}

describe('discovery narrowed to a surface', () => {
  it('serves only the issuer, the key set and the mounted endpoints for a discovery-only surface', async () => {
    const body = await served(SURFACE_A);
    expect(body.issuer).toBe('https://test.example.com');
    expect(body.jwks_uri).toBe('https://test.example.com/.well-known/jwks.json');
    const endpointMembers = Object.keys(body).filter(
      (member) =>
        member.endsWith('_endpoint') || member === 'check_session_iframe' || member === 'jwks_uri'
    );
    expect(endpointMembers).toEqual(['jwks_uri']);
    // The lists stay, empty: a missing member would make a client assume the protocol default.
    for (const member of [
      'response_types_supported',
      'grant_types_supported',
      'response_modes_supported',
      'token_endpoint_auth_methods_supported',
    ]) {
      expect(body[member], member).toEqual([]);
    }
    for (const member of [
      'code_challenge_methods_supported',
      'dpop_signing_alg_values_supported',
      'claims_parameter_supported',
      'native_sso_supported',
      'frontchannel_logout_supported',
      'backchannel_logout_supported',
      'id_token_encryption_alg_values_supported',
      'request_object_encryption_alg_values_supported',
      'tls_client_certificate_bound_access_tokens',
      'backchannel_token_delivery_modes_supported',
      'require_pushed_authorization_requests',
    ]) {
      expect(body, member).not.toHaveProperty(member);
    }
    expect(body.subject_types_supported).toEqual(['public']);
    expect(body.request_parameter_supported).toBe(false);
    expect(body.request_uri_parameter_supported).toBe(false);
  });

  it('advertises the authorization code flow and S256 but no PAR, encryption or pairwise members', async () => {
    const body = await served(SURFACE_WITH_AUTHORIZATION);
    expect(body.authorization_endpoint).toBe('https://test.example.com/authorize');
    expect(body.end_session_endpoint).toBe('https://test.example.com/logout');
    expect(body.response_types_supported).toEqual(['code']);
    expect(body.grant_types_supported).toEqual(['authorization_code']);
    expect(body.response_modes_supported).toEqual(['query', 'form_post']);
    expect(body.code_challenge_methods_supported).toEqual(['S256']);
    expect(body.token_endpoint_auth_methods_supported).toEqual(['none']);
    expect(body.claims_parameter_supported).toBe(true);
    expect(body.subject_types_supported).toEqual(['public']);
    for (const member of [
      'token_endpoint',
      'pushed_authorization_request_endpoint',
      'require_pushed_authorization_requests',
      'id_token_encryption_alg_values_supported',
      'userinfo_encryption_alg_values_supported',
      'authorization_encryption_alg_values_supported',
      'request_object_encryption_alg_values_supported',
      'authorization_signing_alg_values_supported',
      'dpop_signing_alg_values_supported',
      'token_endpoint_auth_signing_alg_values_supported',
      'frontchannel_logout_supported',
      'native_sso_supported',
    ]) {
      expect(body, member).not.toHaveProperty(member);
    }
  });

  it('keeps an empty auth method list when the surface mounts only client_secret_jwt', async () => {
    const original = unfiltered.token_endpoint_auth_methods_supported as string[];
    expect(original).not.toContain('client_secret_jwt');
    const body = await served({
      ...SURFACE_WITH_AUTHORIZATION,
      tokenEndpointAuthMethods: ['client_secret_jwt'],
    });
    expect(body.token_endpoint_auth_methods_supported).toEqual([]);
    clearDiscoveryMetadataCache();
    const none = await served({ ...SURFACE_WITH_AUTHORIZATION, tokenEndpointAuthMethods: [] });
    expect(none.token_endpoint_auth_methods_supported).toEqual([]);
    expect(none.subject_types_supported).toEqual(['public']);
    clearDiscoveryMetadataCache();
    const noSubjects = await served({ ...SURFACE_WITH_AUTHORIZATION, subjectTypes: [] });
    expect(noSubjects.subject_types_supported).toEqual([]);
  });

  it('keeps the grant list, empty, when token exchange is the only grant and is unmounted', async () => {
    const body = await served({ ...SURFACE_WITH_AUTHORIZATION, grantTypes: [] });
    expect(body.grant_types_supported).toEqual([]);
  });

  it('never adds a member or a list value the unfiltered document lacks', async () => {
    for (const surface of [SURFACE_A, SURFACE_WITH_AUTHORIZATION]) {
      clearDiscoveryMetadataCache();
      const body = await served(surface);
      for (const [member, value] of Object.entries(body)) {
        if (
          member === 'request_parameter_supported' ||
          member === 'request_uri_parameter_supported'
        ) {
          continue;
        }
        expect(unfiltered, member).toHaveProperty(member);
        const original = unfiltered[member];
        if (Array.isArray(value)) {
          for (const entry of value) expect(original as unknown[]).toContain(entry);
        } else {
          expect(value).toEqual(original);
        }
      }
    }
  });

  it('lists create in the prompt values only while prompt creation is mounted', async () => {
    const promptsOn = { OAUTH_PROMPT_CREATE_ENABLED: 'true' } as Partial<Env>;
    const { env: open } = baseEnv(promptsOn);
    const openBody = await (await discover(open)).json<Record<string, unknown>>();
    expect(openBody.prompt_values_supported).toContain('create');

    clearDiscoveryMetadataCache();
    const unmounted = baseEnv({ ...promptsOn, OIDC_PROTOCOL_SURFACE: SURFACE_WITH_AUTHORIZATION });
    const unmountedBody = await (await discover(unmounted.env)).json<Record<string, unknown>>();
    expect(unmountedBody.prompt_values_supported).toEqual(['none', 'login', 'consent']);

    clearDiscoveryMetadataCache();
    const mounted = baseEnv({
      ...promptsOn,
      OIDC_PROTOCOL_SURFACE: { ...SURFACE_WITH_AUTHORIZATION, features: ['prompt_create'] },
    });
    const mountedBody = await (await discover(mounted.env)).json<Record<string, unknown>>();
    expect(mountedBody.prompt_values_supported).toContain('create');
  });

  it('answers 503 for a malformed surface and does not cache it', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { env, put } = baseEnv({
      OIDC_PROTOCOL_SURFACE: { version: 1 } as unknown as OidcProtocolSurface,
    });
    const response = await discover(env);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'oidc_protocol_surface_invalid',
    });
    expect(put).not.toHaveBeenCalled();
  });

  it('caches the filtered document under its own key, apart from the unfiltered one', async () => {
    const filtered = baseEnv({ OIDC_PROTOCOL_SURFACE: SURFACE_A });
    await discover(filtered.env);
    await vi.waitFor(() => expect(filtered.put).toHaveBeenCalled());
    const written = filtered.put.mock.calls
      .map((call) => call as unknown as [string, string])
      .find(([key]) => key.includes('discovery'));
    expect(written?.[1]).toBeDefined();
    expect(JSON.parse(written?.[1] ?? '{}')).not.toHaveProperty('authorization_endpoint');
    expect(JSON.parse(written?.[1] ?? '{}')).toHaveProperty('jwks_uri');
  });
});

describe('discovery with key ports', () => {
  let rsaJwk: JWK;
  beforeAll(async () => {
    rsaJwk = { ...(await generateKeySet('port-key', 2048)).publicJWK, alg: 'RS256', use: 'sig' };
  });

  function withPorts(getPublicKeys: () => Promise<{ keys: JWK[] }>) {
    const calls = vi.fn(getPublicKeys);
    return {
      calls,
      ...baseEnv({
        KEY_RUNTIME_PORTS: {
          getPublicKeys: calls,
        } as unknown as Env['KEY_RUNTIME_PORTS'],
        OIDC_PROTOCOL_SURFACE: SURFACE_A,
      }),
    };
  }

  it('publishes the algorithms of the port keys and ignores the environment key', async () => {
    const { env, calls } = withPorts(async () => ({ keys: [rsaJwk] }));
    const body = await (await discover(env)).json<Record<string, unknown>>();
    expect(calls).toHaveBeenCalledWith({ tenantId: 'default', set: 'oidc' });
    expect(body.jwks_uri).toBe('https://test.example.com/.well-known/jwks.json');
    expect(body.id_token_signing_alg_values_supported).toEqual(['RS256']);
  });

  it.each([
    ['no keys', async () => ({ keys: [] as JWK[] })],
    [
      'a failing port',
      async (): Promise<{ keys: JWK[] }> => {
        throw new Error('port down');
      },
    ],
  ])('answers 503 and caches nothing with %s, then recovers', async (_name, read) => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    let readKeys: () => Promise<{ keys: JWK[] }> = read;
    const { env, put } = withPorts(() => readKeys());
    const response = await discover(env);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'signing_keys_unavailable',
    });
    expect(put).not.toHaveBeenCalled();
    readKeys = async () => ({ keys: [rsaJwk] });
    expect((await discover(env)).status).toBe(200);
  });
});
