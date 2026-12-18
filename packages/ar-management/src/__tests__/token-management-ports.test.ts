/**
 * Token revocation, batch revocation and introspection on a runtime with ports (and no
 * Cloudflare binding): the client authentication they share with the token endpoint, what each
 * store is asked, and the answer when a store cannot answer (503, never 500, never a 200 that did
 * nothing, never `active: false` for a token whose state is unknown).
 *
 * Every store is a strict fake: a member it does not offer fails the test when it is touched, and
 * the databases answer only the statements listed for them.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { Hono } from 'hono';
import {
  DestinationProfileReleaseValidationError,
  hashClientSecret,
  RuntimePortUnavailableError,
  type Env,
} from '@authrim/ar-lib-core';
import { batchRevokeHandler, revokeHandler } from '../revoke';
import { introspectHandler } from '../introspect';

const ISSUER = 'https://issuer.example';
const TENANT = 'tenant-a';
const SECRET = 'client-secret-value';

type Row = Record<string, unknown>;
const squash = (sql: string) => sql.replace(/\s+/gu, ' ').trim();

/** An object whose members are only `members`: touching any other one fails the test. */
function strict<T extends object>(name: string, members: T, unexpected: string[]): T {
  return new Proxy(members, {
    get(target, property, receiver) {
      if (typeof property === 'symbol' || property === 'then') {
        return Reflect.get(target, property, receiver);
      }
      if (!(property in target)) {
        unexpected.push(`${name}.${property}`);
        throw new Error(`${name} has no member ${property}`);
      }
      return Reflect.get(target, property, receiver);
    },
  });
}

/** A database answering only the statements it lists; every other statement fails the test. */
function strictDatabase(
  role: string,
  answers: Array<{ match: RegExp; row?: (params: unknown[]) => Row | null; rows?: Row[] }>,
  seen: string[],
  unexpected: string[]
) {
  const answer = (sql: string, params: unknown[] = []) => {
    const text = squash(sql);
    seen.push(`${role}: ${text}`);
    const found = answers.find((candidate) => candidate.match.test(text));
    if (!found) {
      unexpected.push(`${role}: ${text}`);
      throw new Error(`unexpected statement on the ${role} database: ${text}`);
    }
    return { found, params };
  };
  const refuse = (what: string) => () => {
    unexpected.push(`${role}: ${what}`);
    throw new Error(`must not ${what} on the ${role} database`);
  };
  return {
    query: async (sql: string, params?: unknown[]) => answer(sql, params).found.rows ?? [],
    queryOne: async (sql: string, params?: unknown[]) => {
      const { found, params: bound } = answer(sql, params);
      return found.row ? found.row(bound) : null;
    },
    execute: refuse('write'),
    batch: refuse('batch'),
    transaction: refuse('open a transaction'),
    isHealthy: async () => true,
    getType: () => 'postgres',
    close: async () => undefined,
  };
}

let signing: { privateKey: CryptoKey; jwk: JWK };
let clientKey: { privateKey: CryptoKey; jwk: JWK };
let secretHash: string;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256', { extractable: true });
  signing = {
    privateKey: pair.privateKey,
    jwk: { ...(await exportJWK(pair.publicKey)), kid: 'key-1', alg: 'RS256' },
  };
  const client = await generateKeyPair('RS256', { extractable: true });
  clientKey = {
    privateKey: client.privateKey,
    jwk: { ...(await exportJWK(client.publicKey)), kid: 'client-key', alg: 'RS256', use: 'sig' },
  };
  secretHash = await hashClientSecret(SECRET);
});

function clientRow(clientId: string, overrides: Row = {}): Row {
  return {
    enabled: 1,
    client_id: clientId,
    client_name: clientId,
    redirect_uris: '["https://rp.example/cb"]',
    grant_types: '["authorization_code","refresh_token"]',
    response_types: '["code"]',
    scope: 'openid profile offline_access',
    token_endpoint_auth_method: 'client_secret_basic',
    client_secret_hash: secretHash,
    subject_type: 'public',
    tenant_id: TENANT,
    created_at: 1,
    updated_at: 1,
    ...overrides,
  };
}

function clients(): Record<string, Row> {
  return {
    'rp-basic': clientRow('rp-basic'),
    'rp-post': clientRow('rp-post', { token_endpoint_auth_method: 'client_secret_post' }),
    'rp-public': clientRow('rp-public', {
      token_endpoint_auth_method: 'none',
      client_secret_hash: null,
    }),
    // Registered for private_key_jwt, with a secret left from an earlier registration.
    'rp-jwt': clientRow('rp-jwt', {
      token_endpoint_auth_method: 'private_key_jwt',
      jwks: JSON.stringify({ keys: [clientKey.jwk] }),
    }),
    'rp-jwks-uri': clientRow('rp-jwks-uri', {
      token_endpoint_auth_method: 'private_key_jwt',
      jwks_uri: 'https://rp.example/jwks',
      client_secret_hash: null,
    }),
    'rp-mtls': clientRow('rp-mtls', {
      token_endpoint_auth_method: 'tls_client_auth',
      client_secret_hash: null,
    }),
    'rp-secret-jwt': clientRow('rp-secret-jwt', {
      token_endpoint_auth_method: 'client_secret_jwt',
    }),
    'rp-disabled': clientRow('rp-disabled', { enabled: 0 }),
    'rp-other': clientRow('rp-other'),
  };
}

/** The protocol surface of a runtime that mounts neither mutual TLS nor client `jwks_uri` keys. */
const SURFACE = {
  version: 2,
  endpoints: ['token', 'revocation', 'introspection'],
  grantTypes: ['authorization_code', 'refresh_token'],
  responseTypes: ['code'],
  responseModes: ['query'],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: [
    'client_secret_basic',
    'client_secret_post',
    'private_key_jwt',
    'none',
  ],
  requestObjects: { byValue: false },
  logout: [],
  features: [],
};

interface Family {
  tenantId: string;
  clientId: string;
  userId: string;
  firstJti: string;
  lastJti: string;
  version: number;
  revoked: boolean;
}

interface HarnessOptions {
  /** A store or read that fails, by name. */
  fail?: Set<
    | 'revocation_write'
    | 'revocation_read'
    | 'family'
    | 'keys'
    | 'settings'
    | 'client'
    | 'replay'
    | 'profile'
  >;
  /** Settings documents by key. */
  settings?: Record<string, Row>;
  identityMappingPorts?: Record<string, unknown> | null;
  replayed?: boolean;
}

function harness(options: HarnessOptions = {}) {
  const fail = options.fail ?? new Set();
  const seen: string[] = [];
  const unexpected: string[] = [];
  const clientRows = clients();
  const metadata = strictDatabase(
    'metadata',
    [
      {
        match: /^SELECT \* FROM oauth_clients WHERE tenant_id = \? AND client_id = \?$/u,
        row: (params) => {
          if (fail.has('client')) throw new Error('the metadata database is down');
          return clientRows[params[1] as string] ?? null;
        },
      },
    ],
    seen,
    unexpected
  );
  const account = strictDatabase(
    'account',
    [
      {
        match: /^SELECT account\.lifecycle_state AS account_lifecycle_state, /u,
        row: () => ({
          account_lifecycle_state: 'active',
          directory_publication_state: 'active',
          subject_lifecycle_state: 'active',
          metadata_json: null,
        }),
      },
      { match: /^SELECT revocation_generation, revoked_at FROM protocol_release_consents /u },
    ],
    seen,
    unexpected
  );
  const settingsReads: string[] = [];
  const settings = {
    get: vi.fn(async (key: string) => {
      settingsReads.push(key);
      if (fail.has('settings')) throw new Error('the settings store is down');
      if (!key.startsWith('settings:')) {
        unexpected.push(`settings: ${key}`);
        throw new Error(`unexpected settings key ${key}`);
      }
      const document = options.settings?.[key];
      return document ? JSON.stringify(document) : null;
    }),
  };
  const revoked = new Map<string, number>();
  const tokenRevocation = strict(
    'tokenRevocation',
    {
      revoke: vi.fn(async (input: { tenantId: string; jti: string; ttlSeconds: number }) => {
        if (input.tenantId !== TENANT) throw new Error('wrong tenant');
        if (fail.has('revocation_write')) throw new Error('the revocation store is down');
        revoked.set(input.jti, input.ttlSeconds);
        return Date.now() + input.ttlSeconds * 1000;
      }),
      isRevoked: vi.fn(async (input: { tenantId: string; jti: string }) => {
        if (fail.has('revocation_read')) throw new Error('the revocation store is down');
        return revoked.has(input.jti);
      }),
    },
    unexpected
  );
  const families: Family[] = [];
  const familyCalls: unknown[][] = [];
  const refreshTokens = strict(
    'refreshTokens',
    {
      forFamily: vi.fn((scope: { tenantId: string; clientId: string; jti: string }) => {
        const live = (family: Family) =>
          !family.revoked &&
          family.tenantId === scope.tenantId &&
          family.clientId === scope.clientId;
        const unavailable = () => {
          if (fail.has('family')) throw new RuntimePortUnavailableError('refresh_family_store');
        };
        return strict(
          'refreshFamily',
          {
            validateRpc: vi.fn(
              async (userId: string, version: number, clientId: string, jti: string) => {
                familyCalls.push(['validateRpc', userId, version, clientId, jti]);
                unavailable();
                const family = families.find(
                  (candidate) =>
                    live(candidate) &&
                    candidate.userId === userId &&
                    candidate.lastJti === jti &&
                    candidate.version === version
                );
                return family
                  ? {
                      valid: true,
                      family: {
                        version: family.version,
                        last_jti: family.lastJti,
                        first_jti: family.firstJti,
                        user_id: family.userId,
                        client_id: family.clientId,
                        allowed_scope: 'openid offline_access',
                        expires_at: Date.now() + 3_600_000,
                        created_at: 1_700_000_000_000,
                      },
                    }
                  : { valid: false };
              }
            ),
            revokeByJtiRpc: vi.fn(async (jti: string, reason?: string, familyJti?: string) => {
              familyCalls.push(['revokeByJtiRpc', jti, reason, familyJti]);
              unavailable();
              const family = families.find(
                (candidate) =>
                  live(candidate) &&
                  (familyJti ? candidate.firstJti === familyJti : candidate.lastJti === jti)
              );
              if (!family) return false;
              family.revoked = true;
              return true;
            }),
          },
          unexpected
        );
      }),
    },
    unexpected
  );
  const replayGuard = strict(
    'replayGuard',
    {
      record: vi.fn(async () => {
        if (fail.has('replay')) throw new Error('the replay store is down');
        return options.replayed ? ('replayed' as const) : ('recorded' as const);
      }),
    },
    unexpected
  );
  const keys = strict(
    'keys',
    {
      getPublicKeys: vi.fn(async (input: { tenantId: string; set: string }) => {
        if (fail.has('keys')) throw new Error('the key store is down');
        if (input.tenantId !== TENANT || input.set !== 'rsa-signing') {
          throw new Error(`unexpected key read ${JSON.stringify(input)}`);
        }
        return { keys: [signing.jwk], revision: '1', digest: 'd' };
      }),
    },
    unexpected
  );
  const data = strict(
    'data',
    {
      resolveAccount: vi.fn(async (input: { tenantId: string; indexKind: string }) => {
        if (input.tenantId !== TENANT || input.indexKind !== 'account_id') {
          throw new Error(`unexpected account route ${JSON.stringify(input)}`);
        }
        return {
          tenantId: TENANT,
          accountId: 'account:user-1',
          legacyUserId: 'user-1',
          membership: { tenantId: TENANT, accountId: 'account:user-1' },
          coreDb: account,
          piiDb: account,
          coreBindingRef: 'core',
          piiBindingRef: 'pii',
          coreResidencyPartition: 'p',
          piiResidencyPartition: 'p',
          accountRouteGeneration: 1,
          userCacheScope: { routeGeneration: 'r', bindingGeneration: 'b', schemaGeneration: 's' },
          piiCacheMode: 'disabled',
        };
      }),
    },
    unexpected
  );
  const events = { publish: vi.fn(async () => ({ success: true })) };
  const env = {
    ISSUER_URL: ISSUER,
    DEFAULT_TENANT_ID: TENANT,
    ENABLE_RATE_LIMIT: 'false',
    OIDC_PROTOCOL_SURFACE: SURFACE,
    RUNTIME_DATA_PORTS: data,
    AUTH_RUNTIME_PORTS: {
      tokenRevocation,
      refreshTokens,
      replayGuard,
      sessionRevocation: strict('sessionRevocation', {}, unexpected),
    },
    KEY_RUNTIME_PORTS: keys,
    EVENT_RUNTIME_PORTS: events,
    SETTINGS: settings,
    ...(options.identityMappingPorts !== undefined && options.identityMappingPorts !== null
      ? { IDENTITY_MAPPING_READ_PORTS: options.identityMappingPorts }
      : {}),
  } as unknown as Env;

  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    const variables = c as unknown as { set(key: string, value: unknown): void };
    variables.set('tenantId', TENANT);
    variables.set('tenantMetadataContext', { tenantId: TENANT, coreDb: metadata });
    await next();
  });
  app.post('/revoke', revokeHandler);
  app.post('/revoke/batch', batchRevokeHandler);
  app.post('/introspect', introspectHandler);
  app.onError((error, c) => c.json({ error: 'unhandled', message: error.message }, 500));
  const context = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as never;

  const post = (
    path: string,
    form: Record<string, string>,
    headers: Record<string, string> = {}
  ): Promise<Response> =>
    Promise.resolve(
      app.request(
        `${ISSUER}${path}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/x-www-form-urlencoded', ...headers },
          body: new URLSearchParams(form).toString(),
        },
        env,
        context
      )
    );
  const postJson = (path: string, body: unknown, headers: Record<string, string> = {}) =>
    Promise.resolve(
      app.request(
        `${ISSUER}${path}`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json', ...headers },
          body: JSON.stringify(body),
        },
        env,
        context
      )
    );

  return {
    env,
    seen,
    unexpected,
    settingsReads,
    revoked,
    families,
    familyCalls,
    tokenRevocation,
    refreshTokens,
    replayGuard,
    events,
    post,
    postJson,
    /** A refresh family of `rp-basic` whose latest token is `lastJti` (version `version`). */
    family(input: Partial<Family> & { firstJti: string; lastJti: string; version: number }) {
      const family: Family = {
        tenantId: TENANT,
        clientId: 'rp-basic',
        userId: 'user-1',
        revoked: false,
        ...input,
      };
      families.push(family);
      return family;
    },
  };
}

const basic = (clientId: string, secret = SECRET) => ({
  authorization: `Basic ${btoa(`${encodeURIComponent(clientId)}:${encodeURIComponent(secret)}`)}`,
});

async function token(claims: Record<string, unknown> = {}, expiresIn = '10m'): Promise<string> {
  return new SignJWT({
    scope: 'openid offline_access',
    client_id: 'rp-basic',
    token_use: 'access',
    ...claims,
  })
    .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
    .setIssuer(typeof claims.iss === 'string' ? claims.iss : ISSUER)
    .setAudience(typeof claims.aud === 'string' ? claims.aud : ISSUER)
    .setSubject('user-1')
    .setJti(
      typeof claims.jti === 'string' ? claims.jti : `jti-${Math.random().toString(36).slice(2)}`
    )
    .setIssuedAt()
    .setExpirationTime(expiresIn)
    .sign(signing.privateKey);
}

const refreshToken = (
  jti: string,
  fid: string,
  rtv: number,
  claims: Record<string, unknown> = {}
) => token({ token_use: 'refresh', jti, fid, rtv, aud: 'rp-basic', ...claims });

async function assertion(clientId: string, audience: string): Promise<string> {
  return new SignJWT({})
    .setProtectedHeader({ alg: 'RS256', kid: 'client-key' })
    .setIssuer(clientId)
    .setSubject(clientId)
    .setAudience(audience)
    .setJti(`assertion-${Math.random().toString(36).slice(2)}`)
    .setIssuedAt()
    .setExpirationTime('2m')
    .sign(clientKey.privateKey);
}

const JWT_BEARER = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
const UNAVAILABLE = { error: 'temporarily_unavailable' };

// ---------------------------------------------------------------------------------------------
// Client authentication
// ---------------------------------------------------------------------------------------------

describe('client authentication on a runtime with ports', () => {
  type Presentation = (path: string) => Promise<{
    form: Record<string, string>;
    headers: Record<string, string>;
  }>;
  const accepted: Array<[string, Presentation]> = [
    ['client_secret_basic', async () => ({ form: {}, headers: basic('rp-basic') })],
    [
      'client_secret_post',
      async () => ({ form: { client_id: 'rp-post', client_secret: SECRET }, headers: {} }),
    ],
    [
      'private_key_jwt with inline keys',
      async (path) => ({
        form: {
          client_id: 'rp-jwt',
          client_assertion_type: JWT_BEARER,
          client_assertion: await assertion('rp-jwt', `${ISSUER}${path}`),
        },
        headers: {},
      }),
    ],
  ];
  const refused: Array<[string, Presentation, string]> = [
    ['no credentials', async () => ({ form: { client_id: 'rp-basic' }, headers: {} }), ''],
    ['a wrong secret', async () => ({ form: {}, headers: basic('rp-basic', 'wrong') }), ''],
    [
      'an unknown client',
      async () => ({ form: {}, headers: basic('rp-unknown') }),
      'Client authentication failed',
    ],
    [
      'a disabled client',
      async () => ({ form: {}, headers: basic('rp-disabled') }),
      'Client authentication failed',
    ],
    [
      'a secret sent by POST by a client registered for Basic',
      async () => ({ form: { client_id: 'rp-basic', client_secret: SECRET }, headers: {} }),
      'Client must authenticate using client_secret_basic',
    ],
    [
      'a secret left on a client registered for private_key_jwt',
      async () => ({ form: {}, headers: basic('rp-jwt') }),
      'Client must authenticate using private_key_jwt',
    ],
    [
      'a client registered for client_secret_jwt',
      async () => ({ form: {}, headers: basic('rp-secret-jwt') }),
      'Client authentication configuration is invalid',
    ],
    [
      'a client whose keys are at a jwks_uri',
      async (path) => ({
        form: {
          client_id: 'rp-jwks-uri',
          client_assertion_type: JWT_BEARER,
          client_assertion: await assertion('rp-jwks-uri', `${ISSUER}${path}`),
        },
        headers: {},
      }),
      'client_jwks_uri_unavailable',
    ],
    [
      'a mutual-TLS client',
      async () => ({ form: { client_id: 'rp-mtls' }, headers: {} }),
      'mtls_unavailable',
    ],
    [
      'an assertion made for another endpoint',
      async () => ({
        form: {
          client_id: 'rp-jwt',
          client_assertion_type: JWT_BEARER,
          client_assertion: await assertion('rp-jwt', 'https://elsewhere.example/token'),
        },
        headers: {},
      }),
      'Client assertion validation failed',
    ],
    [
      'two methods at once',
      async () => ({ form: { client_secret: SECRET }, headers: basic('rp-basic') }),
      'Multiple client authentication methods are not allowed',
    ],
  ];

  describe.each(['/revoke', '/introspect'])('%s', (path) => {
    it.each(accepted)('accepts %s', async (_label, present) => {
      const h = harness();
      const { form, headers } = await present(path);
      const response = await h.post(path, { token: 'not-a-jwt', ...form }, headers);
      expect(response.status).toBe(200);
      expect(h.unexpected).toEqual([]);
    });

    it.each(refused)('refuses %s with invalid_client', async (_label, present, description) => {
      const h = harness();
      const { form, headers } = await present(path);
      const response = await h.post(path, { token: await token(), ...form }, headers);
      expect(response.status).toBe(401);
      const body = await response.json<Record<string, string>>();
      expect(body.error).toBe('invalid_client');
      if (description) expect(body.error_description).toBe(description);
      // Nothing about the token was read or written.
      expect(h.tokenRevocation.revoke).not.toHaveBeenCalled();
      expect(h.tokenRevocation.isRevoked).not.toHaveBeenCalled();
      expect(h.refreshTokens.forFamily).not.toHaveBeenCalled();
    });

    it('answers 503 when the client cannot be read', async () => {
      const h = harness({ fail: new Set(['client']) });
      const response = await h.post(path, { token: await token() }, basic('rp-basic'));
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject(UNAVAILABLE);
    });

    it('answers 503 when the assertion replay state cannot be recorded', async () => {
      const h = harness({ fail: new Set(['replay']) });
      const response = await h.post(path, {
        token: await token({ client_id: 'rp-jwt' }),
        client_id: 'rp-jwt',
        client_assertion_type: JWT_BEARER,
        client_assertion: await assertion('rp-jwt', `${ISSUER}${path}`),
      });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject(UNAVAILABLE);
    });

    it('refuses a replayed assertion', async () => {
      const h = harness({ replayed: true });
      const response = await h.post(path, {
        token: await token({ client_id: 'rp-jwt' }),
        client_id: 'rp-jwt',
        client_assertion_type: JWT_BEARER,
        client_assertion: await assertion('rp-jwt', `${ISSUER}${path}`),
      });
      expect(response.status).toBe(401);
    });

    it('refuses the device_secret hint by name, before any store is read', async () => {
      const h = harness();
      const response = await h.post(
        path,
        { token: 'opaque-device-secret', token_type_hint: 'device_secret' },
        basic('rp-basic')
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({ error: 'unsupported_token_type' });
      expect(h.tokenRevocation.revoke).not.toHaveBeenCalled();
      expect(h.refreshTokens.forFamily).not.toHaveBeenCalled();
      expect(h.unexpected).toEqual([]);
    });
  });

  it('lets a public client revoke its own tokens, but not introspect', async () => {
    const h = harness();
    const jti = 'public-access';
    const revoke = await h.post('/revoke', {
      client_id: 'rp-public',
      token: await token({ client_id: 'rp-public', jti }),
    });
    expect(revoke.status).toBe(200);
    expect(h.revoked.has(jti)).toBe(true);
    const introspect = await h.post('/introspect', {
      client_id: 'rp-public',
      token: await token({ client_id: 'rp-public' }),
    });
    expect(introspect.status).toBe(401);
  });

  it('refuses a public client that presents a secret', async () => {
    const h = harness();
    const response = await h.post('/revoke', { token: await token() }, basic('rp-public'));
    expect(response.status).toBe(401);
  });
});

// ---------------------------------------------------------------------------------------------
// Revocation
// ---------------------------------------------------------------------------------------------

describe('revocation on a runtime with ports', () => {
  it('revokes an access token in the revocation store, then answers 200', async () => {
    const h = harness();
    const response = await h.post(
      '/revoke',
      { token: await token({ jti: 'access-1' }) },
      basic('rp-basic')
    );
    expect(response.status).toBe(200);
    expect(h.tokenRevocation.revoke).toHaveBeenCalledWith({
      tenantId: TENANT,
      jti: 'access-1',
      ttlSeconds: 3600,
      reason: 'Token revoked',
    });
    expect(h.refreshTokens.forFamily).not.toHaveBeenCalled();
    expect(h.events.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'token.access.revoked', tenantId: TENANT }),
      undefined
    );
    expect(h.unexpected).toEqual([]);
  });

  it('revokes the family of its latest refresh token, whatever the hint says', async () => {
    const h = harness();
    const family = h.family({ firstJti: 'rt-1', lastJti: 'rt-1', version: 1 });
    const response = await h.post(
      '/revoke',
      { token: await refreshToken('rt-1', 'rt-1', 1), token_type_hint: 'access_token' },
      basic('rp-basic')
    );
    expect(response.status).toBe(200);
    expect(family.revoked).toBe(true);
    expect(h.familyCalls).toEqual([
      ['revokeByJtiRpc', 'rt-1', 'Token revocation requested', 'rt-1'],
    ]);
    // Its JWT ID is entered in the revocation store too.
    expect(h.revoked.has('rt-1')).toBe(true);
    expect(h.events.publish).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'token.refresh.revoked' }),
      undefined
    );
    expect(h.unexpected).toEqual([]);
  });

  it('revokes a live family from one of its older refresh tokens', async () => {
    const h = harness();
    // Rotated twice: rt-1 → rt-2 → rt-3.
    const family = h.family({ firstJti: 'rt-1', lastJti: 'rt-3', version: 3 });
    const response = await h.post(
      '/revoke',
      { token: await refreshToken('rt-2', 'rt-1', 2) },
      basic('rp-basic')
    );
    expect(response.status).toBe(200);
    expect(family.revoked).toBe(true);
    // The latest token of the family is then no longer active.
    const introspect = await h.post(
      '/introspect',
      { token: await refreshToken('rt-3', 'rt-1', 3) },
      basic('rp-basic')
    );
    expect(await introspect.json()).toEqual({ active: false });
  });

  it("leaves the user's newer family alone when a token of a replaced family is revoked", async () => {
    const h = harness();
    const current = h.family({ firstJti: 'rt-new', lastJti: 'rt-new', version: 1 });
    const response = await h.post(
      '/revoke',
      { token: await refreshToken('rt-old', 'rt-old-family', 1) },
      basic('rp-basic')
    );
    expect(response.status).toBe(200);
    expect(current.revoked).toBe(false);
  });

  it("answers 200 for another client's token and revokes nothing", async () => {
    const h = harness();
    const family = h.family({
      firstJti: 'rt-1',
      lastJti: 'rt-1',
      version: 1,
      clientId: 'rp-other',
    });
    for (const presented of [
      await token({ client_id: 'rp-other', jti: 'other-access' }),
      await refreshToken('rt-1', 'rt-1', 1, { client_id: 'rp-other' }),
    ]) {
      const response = await h.post('/revoke', { token: presented }, basic('rp-basic'));
      expect(response.status).toBe(200);
    }
    expect(h.tokenRevocation.revoke).not.toHaveBeenCalled();
    expect(h.refreshTokens.forFamily).not.toHaveBeenCalled();
    expect(family.revoked).toBe(false);
  });

  it.each([
    ['garbage', async () => 'not-a-jwt'],
    ['a token without a JWT ID', async () => token({ jti: '' })],
    [
      'a token signed by a key the tenant does not hold',
      async () => {
        const other = await generateKeyPair('RS256');
        return new SignJWT({ client_id: 'rp-basic', token_use: 'access' })
          .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
          .setIssuer(ISSUER)
          .setAudience(ISSUER)
          .setJti('forged')
          .setExpirationTime('10m')
          .sign(other.privateKey);
      },
    ],
    ['a token of another issuer', async () => token({ iss: 'https://other.example' })],
    ['an ID token', async () => token({ token_use: 'id' })],
  ])('answers 200 for %s and writes nothing', async (_label, make) => {
    const h = harness();
    const response = await h.post('/revoke', { token: await make() }, basic('rp-basic'));
    expect(response.status).toBe(200);
    expect(h.tokenRevocation.revoke).not.toHaveBeenCalled();
    expect(h.refreshTokens.forFamily).not.toHaveBeenCalled();
  });

  it.each([
    ['the revocation store cannot record an access token', 'revocation_write', 'access'],
    ['the revocation store cannot record a refresh token', 'revocation_write', 'refresh'],
    ['the family store cannot answer', 'family', 'refresh'],
    ['the verification keys cannot be read', 'keys', 'access'],
    ['the token settings cannot be read', 'settings', 'access'],
  ] as const)('answers 503, never 200, when %s', async (_label, failing, kind) => {
    const h = harness({ fail: new Set([failing]) });
    h.family({ firstJti: 'rt-1', lastJti: 'rt-1', version: 1 });
    const presented =
      kind === 'refresh' ? await refreshToken('rt-1', 'rt-1', 1) : await token({ jti: 'a-1' });
    const response = await h.post('/revoke', { token: presented }, basic('rp-basic'));
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toMatchObject(UNAVAILABLE);
    expect(h.events.publish).not.toHaveBeenCalled();
  });

  it('makes no outbound request', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    try {
      const h = harness();
      h.family({ firstJti: 'rt-1', lastJti: 'rt-1', version: 1 });
      await h.post('/revoke', { token: await refreshToken('rt-1', 'rt-1', 1) }, basic('rp-basic'));
      await h.post('/introspect', { token: await token() }, basic('rp-basic'));
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

// ---------------------------------------------------------------------------------------------
// Batch revocation
// ---------------------------------------------------------------------------------------------

describe('batch revocation on a runtime with ports', () => {
  it('revokes each token of the caller, and reports the others as invalid', async () => {
    const h = harness();
    const family = h.family({ firstJti: 'rt-1', lastJti: 'rt-2', version: 2 });
    const response = await h.postJson(
      '/revoke/batch',
      {
        tokens: [
          { token: await token({ jti: 'access-1' }) },
          { token: await refreshToken('rt-1', 'rt-1', 1) },
          { token: await token({ client_id: 'rp-other' }) },
          { token: 'garbage' },
        ],
      },
      basic('rp-basic')
    );
    expect(response.status).toBe(200);
    const body = await response.json<{
      results: Array<{ status: string }>;
      summary: Record<string, number>;
    }>();
    expect(body.results.map((result) => result.status)).toEqual([
      'revoked',
      'revoked',
      'invalid',
      'invalid',
    ]);
    expect(body.summary).toEqual({ total: 4, revoked: 2, invalid: 2, failed: 0 });
    expect(family.revoked).toBe(true);
    expect([...h.revoked.keys()].sort()).toEqual(['access-1', 'rt-1']);
    expect(h.unexpected).toEqual([]);
  });

  it('answers 503 with the tokens that could not be revoked', async () => {
    const h = harness({ fail: new Set(['revocation_write']) });
    const response = await h.postJson(
      '/revoke/batch',
      { tokens: [{ token: await token() }, { token: 'garbage' }] },
      basic('rp-basic')
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      summary: { total: 2, revoked: 0, invalid: 1, failed: 1 },
    });
  });

  it('answers 503 when the token settings cannot be read', async () => {
    const h = harness({ fail: new Set(['settings']) });
    const response = await h.postJson(
      '/revoke/batch',
      { tokens: [{ token: await token() }] },
      basic('rp-basic')
    );
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject(UNAVAILABLE);
  });

  it('refuses more tokens than the batch limit, before authenticating', async () => {
    const h = harness();
    const response = await h.postJson(
      '/revoke/batch',
      { tokens: Array.from({ length: 101 }, () => ({ token: 'x' })) },
      basic('rp-basic')
    );
    expect(response.status).toBe(400);
    expect(h.seen).toEqual([]);
  });

  it('refuses an empty batch and a malformed item', async () => {
    const h = harness();
    expect((await h.postJson('/revoke/batch', { tokens: [] }, basic('rp-basic'))).status).toBe(400);
    expect(
      (
        await h.postJson(
          '/revoke/batch',
          { tokens: [{ token: 'x', token_type_hint: 'id_token' }] },
          basic('rp-basic')
        )
      ).status
    ).toBe(400);
  });

  it('refuses the device_secret hint by name', async () => {
    const h = harness();
    const response = await h.postJson(
      '/revoke/batch',
      { tokens: [{ token: 'opaque', token_type_hint: 'device_secret' }] },
      basic('rp-basic')
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: 'unsupported_token_type' });
  });

  it.each([
    ['no credentials', {}],
    ['a public client', basic('rp-public')],
    ['a disabled client', basic('rp-disabled')],
    ['a client registered for client_secret_post', basic('rp-post')],
    ['a bearer token', { authorization: 'Bearer abc' }],
  ])('refuses %s', async (_label, headers) => {
    const h = harness();
    const response = await h.postJson(
      '/revoke/batch',
      { tokens: [{ token: await token() }] },
      headers
    );
    expect(response.status).toBe(401);
    expect(h.tokenRevocation.revoke).not.toHaveBeenCalled();
  });
});

// ---------------------------------------------------------------------------------------------
// Introspection
// ---------------------------------------------------------------------------------------------

describe('introspection on a runtime with ports', () => {
  it('answers an active access token, from the stores the runtime has', async () => {
    const h = harness();
    const response = await h.post(
      '/introspect',
      { token: await token({ jti: 'access-1' }) },
      basic('rp-basic')
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      active: true,
      client_id: 'rp-basic',
      sub: 'user-1',
      jti: 'access-1',
      token_type: 'Bearer',
    });
    expect(h.tokenRevocation.isRevoked).toHaveBeenCalledWith({ tenantId: TENANT, jti: 'access-1' });
    expect(h.refreshTokens.forFamily).not.toHaveBeenCalled();
    expect([...new Set(h.seen)].sort()).toEqual([
      'account: SELECT account.lifecycle_state AS account_lifecycle_state, account.directory_publication_state AS directory_publication_state, subject.lifecycle_state AS subject_lifecycle_state, account.metadata_json AS metadata_json FROM identity_accounts account LEFT JOIN identity_subjects subject ON subject.id = account.primary_subject_id AND subject.tenant_id = account.tenant_id WHERE account.tenant_id = ? AND account.user_id = ? LIMIT 1',
      "account: SELECT revocation_generation, revoked_at FROM protocol_release_consents WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND target_id = ?",
      'metadata: SELECT * FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
    ]);
    expect(h.unexpected).toEqual([]);
  });

  it('answers the latest refresh token of a live family active', async () => {
    const h = harness();
    h.family({ firstJti: 'rt-1', lastJti: 'rt-2', version: 2 });
    const response = await h.post(
      '/introspect',
      { token: await refreshToken('rt-2', 'rt-1', 2) },
      basic('rp-basic')
    );
    expect(await response.json()).toMatchObject({ active: true, jti: 'rt-2' });
    expect(h.familyCalls).toEqual([['validateRpc', 'user-1', 2, 'rp-basic', 'rt-2']]);
    // A refresh token is not looked up in the access token revocation store.
    expect(h.tokenRevocation.isRevoked).not.toHaveBeenCalled();
    expect(h.unexpected).toEqual([]);
  });

  it.each([
    ['an older refresh token of the family', () => refreshToken('rt-1', 'rt-1', 1)],
    ['a refresh token of a replaced family', () => refreshToken('rt-2', 'rt-other', 2)],
  ])('answers %s inactive', async (_label, make) => {
    const h = harness();
    h.family({ firstJti: 'rt-1', lastJti: 'rt-2', version: 2 });
    const response = await h.post('/introspect', { token: await make() }, basic('rp-basic'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ active: false });
  });

  it('answers a refresh token inactive once it is revoked, and its family cannot be used', async () => {
    const h = harness();
    const family = h.family({ firstJti: 'rt-1', lastJti: 'rt-1', version: 1 });
    const presented = await refreshToken('rt-1', 'rt-1', 1);
    expect(
      await (await h.post('/introspect', { token: presented }, basic('rp-basic'))).json()
    ).toMatchObject({ active: true });
    expect((await h.post('/revoke', { token: presented }, basic('rp-basic'))).status).toBe(200);
    expect(family.revoked).toBe(true);
    expect(
      await (await h.post('/introspect', { token: presented }, basic('rp-basic'))).json()
    ).toEqual({ active: false });
  });

  it('answers a revoked access token inactive', async () => {
    const h = harness();
    const presented = await token({ jti: 'access-1' });
    await h.post('/revoke', { token: presented }, basic('rp-basic'));
    expect(
      await (await h.post('/introspect', { token: presented }, basic('rp-basic'))).json()
    ).toEqual({ active: false });
  });

  it.each([
    ['expired', () => token({}, '-1m')],
    ["another client's", () => token({ client_id: 'rp-other' })],
    ['garbage', async () => 'not-a-jwt'],
    ['an ID token', () => token({ token_use: 'id' })],
    [
      'signed by a key the tenant does not hold',
      () => token({}).then((jwt) => jwt.replace(/^[^.]+/u, btoa('{"alg":"RS256","kid":"key-9"}'))),
    ],
  ])('answers an %s token inactive', async (_label, make) => {
    const h = harness();
    const response = await h.post('/introspect', { token: await make() }, basic('rp-basic'));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ active: false });
  });

  it.each([
    ['the revocation state of an access token', 'revocation_read', 'access'],
    ['the family of a refresh token', 'family', 'refresh'],
    ['the verification keys', 'keys', 'access'],
    ['the introspection settings', 'settings', 'access'],
  ] as const)('answers 503 when %s cannot be read', async (_label, failing, kind) => {
    const h = harness({ fail: new Set([failing]) });
    h.family({ firstJti: 'rt-1', lastJti: 'rt-1', version: 1 });
    const presented = kind === 'refresh' ? await refreshToken('rt-1', 'rt-1', 1) : await token();
    const response = await h.post('/introspect', { token: presented }, basic('rp-basic'));
    const text = await response.text();
    expect(response.status).toBe(503);
    expect(JSON.parse(text)).toMatchObject(UNAVAILABLE);
    expect(text).not.toContain('user-1');
  });

  describe('extended claims', () => {
    const EXTENDED = {
      'settings:tenant:tenant-a:tokens': { 'tokens.introspection_extended_claims': true },
    };
    const profile = {
      profileId: 'rs-profile',
      profileVersionId: 'rs-profile-v1',
      destinationType: 'resource_server',
      fields: [
        {
          key: 'active',
          label: 'active',
          required: true,
          nullable: false,
          classification: 'internal',
          surfaces: [],
          requiredScopes: [],
          valueType: null,
          valueMultiplicity: null,
          allowedValues: [],
        },
      ],
    };

    it('reads the profile and the mapping of the caller through the mapping ports', async () => {
      const ports = {
        loadResourceServerProfile: vi.fn().mockResolvedValue(profile),
        loadIntrospectionBinding: vi.fn().mockResolvedValue(null),
      };
      const h = harness({ settings: EXTENDED, identityMappingPorts: ports });
      const response = await h.post(
        '/introspect',
        { token: await token({ jti: 'access-1', department: 'Finance' }) },
        basic('rp-basic')
      );
      expect(response.status).toBe(200);
      const body = await response.json<Record<string, unknown>>();
      expect(body).toMatchObject({ active: true, jti: 'access-1' });
      // A claim the profile does not release is not answered.
      expect(body).not.toHaveProperty('department');
      expect(ports.loadResourceServerProfile).toHaveBeenCalledWith({
        tenantId: TENANT,
        resourceServerId: 'rp-basic',
      });
      expect(ports.loadIntrospectionBinding).toHaveBeenCalledWith({
        tenantId: TENANT,
        resourceServerId: 'rp-basic',
        destinationProfileId: 'rs-profile',
      });
      expect(h.unexpected).toEqual([]);
    });

    it('answers the protocol claims alone for a caller with no profile', async () => {
      const ports = {
        loadResourceServerProfile: vi.fn().mockResolvedValue(null),
        loadIntrospectionBinding: vi.fn(),
      };
      const h = harness({ settings: EXTENDED, identityMappingPorts: ports });
      const response = await h.post(
        '/introspect',
        { token: await token({ department: 'Finance' }) },
        basic('rp-basic')
      );
      const body = await response.json<Record<string, unknown>>();
      expect(body).toMatchObject({ active: true });
      expect(body).not.toHaveProperty('department');
      expect(ports.loadIntrospectionBinding).not.toHaveBeenCalled();
    });

    it.each([
      [
        'the profile cannot be read',
        {
          loadResourceServerProfile: vi.fn().mockRejectedValue(new Error('the database is down')),
          loadIntrospectionBinding: vi.fn(),
        },
      ],
      [
        'the mapping cannot be read',
        {
          loadResourceServerProfile: vi.fn().mockResolvedValue(profile),
          loadIntrospectionBinding: vi.fn().mockRejectedValue(new Error('the database is down')),
        },
      ],
      ['the runtime has no introspection reads', {}],
      ['the runtime has no mapping ports', null],
    ])('answers 503 when %s', async (_label, ports) => {
      const h = harness({ settings: EXTENDED, identityMappingPorts: ports });
      const response = await h.post(
        '/introspect',
        { token: await token({ department: 'Finance' }) },
        basic('rp-basic')
      );
      const text = await response.text();
      expect(response.status).toBe(503);
      expect(JSON.parse(text)).toEqual({
        error: 'temporarily_unavailable',
        error_description: 'Identity mapping is temporarily unavailable',
      });
      expect(text).not.toContain('Finance');
    });

    it('answers a profile configured wrongly as a server error, as Cloudflare does', async () => {
      const ports = {
        loadResourceServerProfile: vi
          .fn()
          .mockRejectedValue(
            new DestinationProfileReleaseValidationError(
              'Multiple active Resource Server destination profiles match the authenticated client',
              'destination_profile_ambiguous'
            )
          ),
        loadIntrospectionBinding: vi.fn(),
      };
      const h = harness({ settings: EXTENDED, identityMappingPorts: ports });
      const response = await h.post('/introspect', { token: await token() }, basic('rp-basic'));
      expect(response.status).toBe(500);
      expect(await response.text()).not.toContain('user-1');
    });

    it('reads no profile where extended claims are off', async () => {
      const ports = {
        loadResourceServerProfile: vi.fn(),
        loadIntrospectionBinding: vi.fn(),
      };
      const h = harness({ identityMappingPorts: ports });
      const response = await h.post(
        '/introspect',
        { token: await token({ department: 'Finance' }) },
        basic('rp-basic')
      );
      const body = await response.json<Record<string, unknown>>();
      expect(body).toMatchObject({ active: true });
      expect(body).not.toHaveProperty('department');
      expect(ports.loadResourceServerProfile).not.toHaveBeenCalled();
    });
  });
});
