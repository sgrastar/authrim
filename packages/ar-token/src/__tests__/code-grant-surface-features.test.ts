/**
 * The authorization code grant on a runtime with ports and a declared protocol surface: the
 * optional features the surface mounts work there (a DPoP proof is verified and its jti recorded
 * by the runtime's replay guard, a resource indicator becomes the access token's audience), and a
 * client whose authentication needs what the surface does not mount (keys at a jwks_uri) is
 * refused without any call being made.
 */
import {
  mocks,
  resetHarness,
  postClient,
  postToken,
  codeRequest,
  expectOAuthError,
  accessTokenClaims,
} from './helpers/mut-authcode-harness';
import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair } from 'jose';
import { createAuthCodeData } from './helpers/fixtures';
import type { MockEnv } from './helpers/mocks';

const actual = await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');

const TOKEN_URL = 'https://auth.example.com/oauth/token';

const SURFACE = {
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

let env: MockEnv;
let recorded: Set<string>;
let replayGuard: { record: Mock; isRecorded: Mock };

/** A runtime with ports: the code authority answers for `data`; no refresh store. */
function portRuntime(data: object) {
  const authority = {
    storeCodeRpc: vi.fn(),
    authorityInfoRpc: vi.fn().mockResolvedValue({ authorityVersion: 1 }),
    consumeCodeRpc: vi.fn().mockResolvedValue(data),
    registerIssuedTokensV2Rpc: vi.fn().mockResolvedValue({ v: 1, result: 'registered' }),
    abandonIssuedTokensRpc: vi.fn(),
    attachReplayedIssueRpc: vi.fn(),
    settleRpc: vi.fn().mockResolvedValue({ v: 1, result: 'settled' }),
  };
  recorded = new Set();
  // The store's insert-if-absent: a key is recorded once.
  replayGuard = {
    record: vi.fn(async ({ tenantId, key }: { tenantId: string; key: string }) => {
      const id = `${tenantId}:${key}`;
      if (recorded.has(id)) return 'replayed';
      recorded.add(id);
      return 'recorded';
    }),
    isRecorded: vi.fn(),
  };
  const ports = env as unknown as Record<string, unknown>;
  ports.AUTH_RUNTIME_PORTS = {
    sessions: {},
    authorizationCodes: authority,
    sessionClients: {
      register: vi.fn(),
      list: vi.fn(),
      resolveOidcSid: vi.fn(),
      purgeEndedSessions: vi.fn(),
    },
    tokenRevocation: { revoke: vi.fn(), isRevoked: vi.fn().mockResolvedValue(false) },
    replayGuard,
  };
  ports.OIDC_PROTOCOL_SURFACE = SURFACE;
  ports.REFRESH_TOKEN_ROTATOR = undefined;
  env.AUTH_CODE_STORE.get = vi.fn().mockReturnValue(authority);
  return authority;
}

async function dpopProof(): Promise<string> {
  const { privateKey, publicKey } = await generateKeyPair('ES256');
  const jwk = await exportJWK(publicKey);
  return new SignJWT({ htm: 'POST', htu: TOKEN_URL, jti: crypto.randomUUID() })
    .setProtectedHeader({ alg: 'ES256', typ: 'dpop+jwt', jwk })
    .setIssuedAt()
    .sign(privateKey);
}

beforeEach(() => {
  env = resetHarness();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('DPoP at the token endpoint on a runtime with ports', () => {
  it('verifies the proof, records its jti in the replay guard and binds the token to its key', async () => {
    const client = postClient();
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: 'api:read' });
    portRuntime(data);
    const proof = await dpopProof();
    mocks.extractDPoPProof.mockReturnValue(proof);
    mocks.validateDPoPProof.mockImplementation(actual.validateDPoPProof);

    const { response, body } = await postToken(env, codeRequest(client, data), { DPoP: proof });
    expect(response.status).toBe(200);
    expect(body.token_type).toBe('DPoP');
    expect(replayGuard.record).toHaveBeenCalledTimes(1);
    const cnf = accessTokenClaims().cnf as { jkt?: string };
    expect(typeof cnf.jkt).toBe('string');
    expect(cnf.jkt?.length).toBeGreaterThan(20);
  });

  it('refuses the same proof a second time, before the code is consumed', async () => {
    const client = postClient();
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: 'api:read' });
    const authority = portRuntime(data);
    const proof = await dpopProof();
    mocks.extractDPoPProof.mockReturnValue(proof);
    mocks.validateDPoPProof.mockImplementation(actual.validateDPoPProof);

    expect((await postToken(env, codeRequest(client, data), { DPoP: proof })).response.status).toBe(
      200
    );
    const replay = await postToken(env, codeRequest(client, data), { DPoP: proof });
    expect(replay.response.status).toBe(400);
    expect(authority.consumeCodeRpc).toHaveBeenCalledTimes(1);
    expect(mocks.createAccessToken).toHaveBeenCalledTimes(1);
  });

  it('refuses a proof when the replay guard cannot answer', async () => {
    const client = postClient();
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: 'api:read' });
    const authority = portRuntime(data);
    replayGuard.record.mockRejectedValue(new Error('store down'));
    const proof = await dpopProof();
    mocks.extractDPoPProof.mockReturnValue(proof);
    mocks.validateDPoPProof.mockImplementation(actual.validateDPoPProof);

    const result = await postToken(env, codeRequest(client, data), { DPoP: proof });
    expect(result.response.status).not.toBe(200);
    expect(authority.consumeCodeRpc).not.toHaveBeenCalled();
  });
});

describe('resource indicators at the token endpoint on a runtime with ports', () => {
  it('issues the access token for the requested resource the grant holds', async () => {
    const client = postClient();
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: 'api:read' });
    const authority = portRuntime(data);
    const result = await postToken(
      env,
      codeRequest(client, data, { resource: 'svc://confidential-api' })
    );
    expect(result.response.status).toBe(200);
    expect(authority.consumeCodeRpc).toHaveBeenCalledWith(
      expect.objectContaining({ expectedResource: 'svc://confidential-api' })
    );
    expect(accessTokenClaims().aud).toBe('svc://confidential-api');
  });

  it('refuses a resource the grant does not hold, as the authority answers it', async () => {
    const client = postClient();
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: 'api:read' });
    const authority = portRuntime(data);
    // The authority compares the target with the one the grant pinned, before spending the code.
    authority.consumeCodeRpc.mockImplementation(async (request: { expectedResource?: string }) => {
      if (request.expectedResource !== 'svc://confidential-api') {
        throw new Error('invalid_grant: Resource mismatch');
      }
      return data;
    });
    const result = await postToken(env, codeRequest(client, data, { resource: 'svc://other' }));
    expectOAuthError(
      result,
      400,
      'invalid_target',
      'Requested resource does not match the authorization grant'
    );
    expect(authority.consumeCodeRpc).toHaveBeenCalledWith(
      expect.objectContaining({ expectedResource: 'svc://other' })
    );
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });
});

describe('client authentication the surface does not mount, on a runtime with ports', () => {
  it('refuses keys at a jwks_uri as invalid_client, named, without fetching them or spending the code', async () => {
    const client = postClient({
      token_endpoint_auth_method: 'private_key_jwt',
      client_secret_hash: undefined,
      jwks_uri: 'https://rp.example.test/jwks.json',
    });
    mocks.getClientCached.mockResolvedValue(client);
    mocks.parseToken.mockReturnValue({ sub: client.client_id });
    mocks.validateClientAssertion.mockImplementation(actual.validateClientAssertion);
    const fetchSpy = vi.fn();
    vi.stubGlobal('fetch', fetchSpy);
    const data = createAuthCodeData({ scope: 'api:read' });
    const authority = portRuntime(data);
    const result = await postToken(env, {
      grant_type: 'authorization_code',
      code: 'c',
      redirect_uri: data.redirectUri,
      client_assertion: 'a.b.c',
      client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer',
    });
    // The client is told why, before any credential is checked.
    expectOAuthError(result, 401, 'invalid_client', 'client_jwks_uri_unavailable');
    expect(mocks.validateClientAssertion).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(authority.consumeCodeRpc).not.toHaveBeenCalled();
  });

  it('refuses a mutual-TLS client as invalid_client, named, without spending the code', async () => {
    const client = postClient({
      token_endpoint_auth_method: 'tls_client_auth',
      client_secret_hash: undefined,
    });
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: 'api:read' });
    const authority = portRuntime(data);
    const result = await postToken(env, codeRequest(client, data));
    expectOAuthError(result, 401, 'invalid_client', 'mtls_unavailable');
    expect(authority.consumeCodeRpc).not.toHaveBeenCalled();
    expect(mocks.createAccessToken).not.toHaveBeenCalled();
  });

  it('answers as before where no surface is declared', async () => {
    const client = postClient({
      token_endpoint_auth_method: 'tls_client_auth',
      client_secret_hash: undefined,
    });
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: 'api:read' });
    portRuntime(data);
    (env as unknown as Record<string, unknown>).OIDC_PROTOCOL_SURFACE = undefined;
    const result = await postToken(env, codeRequest(client, data));
    expect((result.body as { error_description?: string }).error_description).not.toBe(
      'mtls_unavailable'
    );
  });
});

describe('offline_access on a runtime without a refresh store', () => {
  it('completes the sign-in with no refresh token', async () => {
    const client = postClient();
    mocks.getClientCached.mockResolvedValue(client);
    const data = createAuthCodeData({ scope: 'openid offline_access' });
    portRuntime(data);
    const { response, body } = await postToken(env, codeRequest(client, data));
    expect(response.status).toBe(200);
    expect(typeof body.access_token).toBe('string');
    expect(body).not.toHaveProperty('refresh_token');
  });
});
