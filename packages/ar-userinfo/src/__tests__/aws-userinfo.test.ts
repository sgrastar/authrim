/**
 * The AWS entrypoint of the UserInfo endpoint (src/aws-userinfo.ts): which requests reach the
 * app and the named refusal when a port the handler reads is missing; then the handler itself,
 * run on a runtime that has ports (and no Cloudflare binding) against stores that answer only
 * the statements and keys UserInfo is expected to read.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import { Hono } from 'hono';
import {
  IdentityMappingResolutionError,
  RELEASE_APPROVAL_CLAIM,
  RELEASE_APPROVE_ALL,
  type Env,
} from '@authrim/ar-lib-core';

const app = vi.hoisted(() => ({ fetch: vi.fn() }));
vi.mock('../index', () => ({ default: app }));

import { AWS_USERINFO_ROUTES, fetchAwsUserinfo, isAwsUserinfoRoute } from '../aws-userinfo';
import type * as PublicTypes from '../aws-userinfo.public';
import { clientSurfaceRefusal } from '../client-surface';
import { userinfoHandler } from '../userinfo';

const ISSUER = 'https://issuer.example';
const TENANT = 'tenant-a';
const context = { waitUntil: vi.fn(), passThroughOnException: vi.fn() } as never;

function request(method: string, path = '/userinfo', headers: Record<string, string> = {}) {
  return new Request(`${ISSUER}${path}`, { method, headers });
}

function entryEnv(overrides: Record<string, unknown> = {}, auth: Record<string, unknown> = {}) {
  return {
    RUNTIME_DATA_PORTS: {},
    KEY_RUNTIME_PORTS: {},
    AUTH_RUNTIME_PORTS: {
      rateLimit: {},
      sessionRevocation: {},
      tokenRevocation: {},
      ...auth,
    },
    ...overrides,
  } as unknown as Env;
}

async function refusal(response: Response) {
  const body: Record<string, string> = await response.json();
  return { status: response.status, cache: response.headers.get('cache-control'), body };
}

describe('the AWS UserInfo entrypoint', () => {
  beforeEach(() => {
    app.fetch.mockReset().mockImplementation(async () => Response.json({ handled: true }));
  });

  it('serves GET and POST /userinfo and its preflight, and nothing else', () => {
    expect(AWS_USERINFO_ROUTES).toEqual(['GET /userinfo', 'POST /userinfo']);
    for (const method of ['GET', 'POST', 'OPTIONS', 'get', 'options']) {
      expect(isAwsUserinfoRoute(method, '/userinfo'), method).toBe(true);
    }
    for (const [method, path] of [
      ['PUT', '/userinfo'],
      ['PATCH', '/userinfo'],
      ['DELETE', '/userinfo'],
      ['HEAD', '/userinfo'],
      ['GET', '/userinfo/'],
      ['GET', '/Userinfo'],
      ['GET', '/%75serinfo'],
      ['GET', '/userinfo%2F'],
      ['GET', '/userinfo/extra'],
      ['GET', '//userinfo'],
      ['GET', '/api/userinfo'],
      ['GET', '/api/health'],
      ['GET', '/health/live'],
      ['GET', '/health/ready'],
      ['GET', '/api/protected/fapi-resource'],
      ['GET', '/api/protected/customer-profiles/x'],
      ['PATCH', '/api/protected/customer-profiles/x'],
    ]) {
      expect(isAwsUserinfoRoute(method, path), `${method} ${path}`).toBe(false);
    }
  });

  it.each(['GET', 'POST', 'OPTIONS'])('hands %s /userinfo to the app unchanged', async (method) => {
    const incoming = request(method);
    const response = await fetchAwsUserinfo(incoming, entryEnv(), context);
    expect(response.status).toBe(200);
    expect(app.fetch).toHaveBeenCalledTimes(1);
    expect(app.fetch).toHaveBeenCalledWith(incoming, expect.anything(), context);
  });

  it.each([
    ['PUT', '/userinfo'],
    ['GET', '/userinfo/'],
    ['GET', '/%75serinfo'],
    ['GET', '/api/health'],
    ['GET', '/api/protected/customer-profiles/x'],
  ])('answers 404 for %s %s without reaching the app', async (method, path) => {
    const response = await fetchAwsUserinfo(request(method, path), entryEnv(), context);
    expect(response.status).toBe(404);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['RUNTIME_DATA_PORTS', 'runtime_data_ports_unavailable'],
    ['AUTH_RUNTIME_PORTS', 'auth_runtime_ports_unavailable'],
    ['KEY_RUNTIME_PORTS', 'key_runtime_ports_unavailable'],
  ])('names a missing %s', async (binding, code) => {
    const env = entryEnv() as unknown as Record<string, unknown>;
    delete env[binding];
    const result = await refusal(await fetchAwsUserinfo(request('GET'), env as never, context));
    expect(result).toEqual({
      status: 503,
      cache: 'no-store',
      body: { error: 'temporarily_unavailable', error_description: code },
    });
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it.each([
    ['no revocation store', { tokenRevocation: undefined }, 'token_revocation_state_unavailable'],
    [
      'no authentication state',
      { sessionRevocation: undefined },
      'session_revocation_state_unavailable',
    ],
    ['no rate limiter', { rateLimit: undefined }, 'auth_runtime_rate_limit_unavailable'],
  ])('names %s', async (_name, auth, code) => {
    const result = await refusal(
      await fetchAwsUserinfo(request('GET'), entryEnv({}, auth), context)
    );
    expect(result.status).toBe(503);
    expect(result.body.error_description).toBe(code);
    expect(app.fetch).not.toHaveBeenCalled();
  });

  it('runs without a rate limiter only where rate limiting is switched off', async () => {
    const env = entryEnv({ ENABLE_RATE_LIMIT: 'false' }, { rateLimit: undefined });
    expect((await fetchAwsUserinfo(request('GET'), env, context)).status).toBe(200);
  });

  it('declares the types it exports', () => {
    const declared: {
      routes: typeof PublicTypes.AWS_USERINFO_ROUTES;
      match: typeof PublicTypes.isAwsUserinfoRoute;
      fetch: typeof PublicTypes.fetchAwsUserinfo;
    } = {
      routes: AWS_USERINFO_ROUTES,
      match: isAwsUserinfoRoute,
      fetch: fetchAwsUserinfo,
    };
    expect(Object.keys(declared)).toHaveLength(3);
  });
});

describe('the protocol surface refusals', () => {
  const surface = (overrides: Record<string, unknown> = {}) => ({
    version: 2,
    endpoints: ['userinfo'],
    grantTypes: [],
    responseTypes: [],
    responseModes: [],
    subjectTypes: ['public'],
    tokenEndpointAuthMethods: [],
    requestObjects: { byValue: false },
    logout: [],
    features: [],
    ...overrides,
  });
  const env = (value: unknown) => ({ OIDC_PROTOCOL_SURFACE: value }) as never;

  it('refuses nothing where no surface is declared', () => {
    expect(
      clientSurfaceRefusal(env(undefined), {
        subject_type: 'pairwise',
        userinfo_encrypted_response_alg: 'RSA-OAEP',
      })
    ).toBeNull();
  });

  it('refuses a pairwise app and an encrypted answer where they are not mounted', () => {
    expect(clientSurfaceRefusal(env(surface()), { subject_type: 'pairwise' })).toBe(
      'pairwise_subject_unavailable'
    );
    expect(
      clientSurfaceRefusal(env(surface()), { userinfo_encrypted_response_alg: 'RSA-OAEP' })
    ).toBe('token_encryption_unavailable');
  });

  it('refuses everything where the declared surface is malformed', () => {
    expect(clientSurfaceRefusal(env({ version: 1 }), { subject_type: 'pairwise' })).toBe(
      'pairwise_subject_unavailable'
    );
    expect(
      clientSurfaceRefusal(env({ version: 1 }), { userinfo_encrypted_response_alg: 'RSA-OAEP' })
    ).toBe('token_encryption_unavailable');
  });

  it('lets a public app with a plain answer through', () => {
    expect(clientSurfaceRefusal(env(surface()), { subject_type: 'public' })).toBeNull();
    expect(clientSurfaceRefusal(env(surface()), {})).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// The handler on a runtime with ports.
// ---------------------------------------------------------------------------------------------

type Row = Record<string, unknown>;
interface Statement {
  /** The database that ran it. */
  role: 'metadata' | 'account' | 'pii';
  sql: string;
  params: unknown[];
}

const squash = (sql: string) => sql.replace(/\s+/gu, ' ').trim();

/** A database that answers exactly the statements it was given and refuses every other one. */
function strictDatabase(
  role: Statement['role'],
  answers: Array<{ match: RegExp; row?: Row | null; rows?: Row[] }>,
  seen: Statement[],
  unexpected: string[]
) {
  const answer = (sql: string, params: unknown[] = []) => {
    const text = squash(sql);
    seen.push({ role, sql: text, params });
    const found = answers.find((candidate) => candidate.match.test(text));
    if (!found) {
      unexpected.push(`${role}: ${text}`);
      throw new Error(`unexpected statement on the ${role} database: ${text}`);
    }
    return found;
  };
  const refuse = (what: string) => () => {
    unexpected.push(`${role}: ${what}`);
    throw new Error(`UserInfo must not ${what} on the ${role} database`);
  };
  return {
    query: async (sql: string, params?: unknown[]) => answer(sql, params).rows ?? [],
    queryOne: async (sql: string, params?: unknown[]) => answer(sql, params).row ?? null,
    execute: refuse('write'),
    batch: refuse('batch'),
    transaction: refuse('open a transaction'),
    isHealthy: async () => true,
    getType: () => 'postgres',
    close: async () => undefined,
  };
}

const CLIENT_ROW: Row = {
  enabled: 1,
  client_id: 'client-1',
  client_name: 'Client one',
  redirect_uris: '["https://rp.example/cb"]',
  grant_types: '["authorization_code"]',
  response_types: '["code"]',
  scope: 'openid profile',
  token_endpoint_auth_method: 'none',
  subject_type: 'public',
  tenant_id: TENANT,
  created_at: 1,
  updated_at: 1,
};

const ACCOUNT_ROW: Row = {
  id: 'account:user-1',
  tenant_id: TENANT,
  account_type: 'user',
  registration_state: 'registered',
  lifecycle_state: 'active',
  user_id: 'user-1',
  primary_subject_id: 'subject-1',
  display_label: 'Test User',
  metadata_json: null,
  directory_publication_state: 'active',
  account_route_generation: 1,
  created_at: 1_700_000_000,
  updated_at: 1_700_000_000,
  deleted_at: null,
};

const SUBJECT_ROW: Row = {
  id: 'subject-1',
  tenant_id: TENANT,
  subject_type: 'person',
  lifecycle_state: 'active',
  display_label: 'Test User',
  primary_account_id: 'account:user-1',
  risk_tier: null,
  assurance_level: null,
  metadata_json: null,
  profile_json: '{}',
  created_at: 1_700_000_000,
  updated_at: 1_700_000_000,
  deleted_at: null,
};

const ROLE_ROW: Row = {
  id: 'role-1',
  name: 'editor',
  display_name: 'Editor',
  description: null,
  permissions_json: '[]',
  role_type: 'custom',
  grant_tier: 0,
  is_assignable: 1,
  is_system: 0,
};

const ROLE_ASSIGNMENT_ROW: Row = {
  id: 'assignment-1',
  role_id: 'role-1',
  scope_type: 'global',
  scope_target: '',
  expires_at: null,
  assigned_by: null,
  created_at: 1_700_000_000,
};

interface Harness {
  env: Env;
  seen: Statement[];
  unexpected: string[];
  revocation: { isRevoked: ReturnType<typeof vi.fn> };
  replayGuard: { record: ReturnType<typeof vi.fn>; isRecorded: ReturnType<typeof vi.fn> };
  keys: { getPublicKeys: ReturnType<typeof vi.fn> };
  settingsReads: string[];
  fetch(init?: RequestInit): Promise<Response>;
  token(claims?: Record<string, unknown>): Promise<string>;
}

let signing: { privateKey: CryptoKey; jwk: JWK };

async function harness(
  options: {
    client?: Row | null;
    clientRows?: Row[];
    consentRevocation?: Row | null;
    /** The account holds a role, so the roles and groups it is disclosed are not empty. */
    withRole?: boolean;
    extraEnv?: Record<string, unknown>;
    revokedJtis?: Set<string>;
    revocationFails?: boolean;
    jwks?: JWK[];
  } = {}
): Promise<Harness> {
  if (!signing) {
    const pair = await generateKeyPair('RS256', { extractable: true });
    const jwk = await exportJWK(pair.publicKey);
    signing = { privateKey: pair.privateKey, jwk: { ...jwk, kid: 'key-1', alg: 'RS256' } };
  }
  const seen: Statement[] = [];
  const unexpected: string[] = [];
  const metadata = strictDatabase(
    'metadata',
    [
      {
        match: /^SELECT \* FROM oauth_clients WHERE tenant_id = \? AND client_id = \?$/u,
        row: options.client === undefined ? CLIENT_ROW : options.client,
      },
      // The tenant's group and role definitions (it defines none).
      { match: /\bFROM "groups" /u, rows: [] },
      { match: /\bFROM dynamic_group_rules\b/u, rows: [] },
      { match: /\bFROM roles\b/u, rows: options.withRole ? [ROLE_ROW] : [] },
    ],
    seen,
    unexpected
  );
  const account = strictDatabase(
    'account',
    [
      {
        match: /^SELECT \* FROM identity_accounts WHERE user_id = \? AND tenant_id = \? /u,
        row: ACCOUNT_ROW,
      },
      {
        match: /^SELECT \* FROM identity_subjects WHERE id = \? AND tenant_id = \? /u,
        row: SUBJECT_ROW,
      },
      {
        match: /^SELECT \* FROM contact_points WHERE subject_id = \? AND tenant_id = \? /u,
        rows: [],
      },
      {
        match: /^SELECT revocation_generation, revoked_at FROM protocol_release_consents /u,
        row: options.consentRevocation ?? null,
      },
      // Roles and groups of the account (an account that holds none).
      {
        match:
          /^SELECT account_type FROM identity_accounts WHERE user_id = \? AND tenant_id = \?$/u,
        row: { account_type: 'user' },
      },
      {
        match: /\bFROM role_assignments\b/u,
        rows: options.withRole ? [ROLE_ASSIGNMENT_ROW] : [],
      },
      { match: /\bFROM group_memberships\b/u, rows: [] },
      { match: /\bFROM "groups" /u, rows: [] },
      { match: /\bFROM dynamic_group_/u, rows: [] },
    ],
    seen,
    unexpected
  );
  const pii = strictDatabase(
    'pii',
    [
      {
        match: /^SELECT \* FROM account_pii_records WHERE tenant_id = \? AND user_id = \? /u,
        row: null,
      },
    ],
    seen,
    unexpected
  );
  const settingsReads: string[] = [];
  const settings = {
    get: vi.fn(async (key: string) => {
      settingsReads.push(key);
      if (!key.startsWith('settings:')) {
        unexpected.push(`settings: ${key}`);
        throw new Error(`unexpected settings key ${key}`);
      }
      return null;
    }),
  };
  const revocation = {
    isRevoked: vi.fn(async (input: { tenantId: string; jti: string }) => {
      if (options.revocationFails) throw new Error('the revocation store is down');
      return options.revokedJtis?.has(input.jti) ?? false;
    }),
  };
  const replayGuard = {
    record: vi.fn(async () => 'recorded' as const),
    isRecorded: vi.fn(async () => false),
  };
  const keys = {
    getPublicKeys: vi.fn(async (input: { tenantId: string; set: string }) => {
      if (input.tenantId !== TENANT || input.set !== 'rsa-signing') {
        throw new Error(`unexpected key read ${JSON.stringify(input)}`);
      }
      return { keys: options.jwks ?? [signing.jwk], revision: '1', digest: 'd' };
    }),
  };
  const membership = {
    tenantId: TENANT,
    accountId: 'account:user-1',
  };
  const data = {
    resolveTenant: vi.fn(),
    resolveAccount: vi.fn(async (input: { tenantId: string; indexKind: string }) => {
      if (input.tenantId !== TENANT || input.indexKind !== 'account_id') {
        throw new Error(`unexpected account route ${JSON.stringify(input)}`);
      }
      return {
        tenantId: TENANT,
        accountId: 'account:user-1',
        legacyUserId: 'user-1',
        membership,
        coreDb: account,
        piiDb: pii,
        coreBindingRef: 'core',
        piiBindingRef: 'pii',
        coreResidencyPartition: 'p',
        piiResidencyPartition: 'p',
        accountRouteGeneration: 1,
        userCacheScope: { routeGeneration: 'r', bindingGeneration: 'b', schemaGeneration: 's' },
        piiCacheMode: 'disabled',
      };
    }),
    resolveAccountCore: vi.fn(),
    resolveAccountPiiForAudit: vi.fn(),
  };
  const env = {
    ISSUER_URL: ISSUER,
    DEFAULT_TENANT_ID: TENANT,
    ENABLE_RATE_LIMIT: 'false',
    RUNTIME_DATA_PORTS: data,
    AUTH_RUNTIME_PORTS: {
      tokenRevocation: revocation,
      replayGuard,
      sessionRevocation: {},
    },
    KEY_RUNTIME_PORTS: keys,
    SETTINGS: settings,
    ...options.extraEnv,
  } as unknown as Env;

  const userinfo = new Hono<{ Bindings: Env }>();
  userinfo.use('*', async (c, next) => {
    const variables = c as unknown as { set(key: string, value: unknown): void };
    variables.set('tenantId', TENANT);
    variables.set('tenantMetadataContext', { tenantId: TENANT, coreDb: metadata });
    await next();
  });
  userinfo.get('/userinfo', userinfoHandler);
  userinfo.post('/userinfo', userinfoHandler);

  const token = async (claims: Record<string, unknown> = {}) =>
    new SignJWT({
      scope: 'openid profile',
      client_id: 'client-1',
      token_use: 'access',
      [RELEASE_APPROVAL_CLAIM]: [RELEASE_APPROVE_ALL],
      ...claims,
    })
      .setProtectedHeader({ alg: 'RS256', kid: 'key-1' })
      .setIssuer(ISSUER)
      .setAudience(ISSUER)
      .setSubject('user-1')
      .setJti(
        typeof claims.jti === 'string' ? claims.jti : `jti-${Math.random().toString(36).slice(2)}`
      )
      .setIssuedAt()
      .setExpirationTime('10m')
      .sign(signing.privateKey);

  return {
    env,
    seen,
    unexpected,
    revocation,
    replayGuard,
    keys,
    settingsReads,
    token,
    fetch: (init) => Promise.resolve(userinfo.request(`${ISSUER}/userinfo`, init, env, context)),
  };
}

const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

describe('the UserInfo handler on a runtime with ports', () => {
  it('answers the claims of the account a valid access token was issued for', async () => {
    const h = await harness();
    const response = await h.fetch(bearer(await h.token({ jti: 'access-jti' })));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      sub: 'user-1',
      name: 'Test User',
      updated_at: 1_700_000_000,
    });
    // The token was checked against the tenant's own revocation store and verification keys.
    expect(h.revocation.isRevoked).toHaveBeenCalledWith({
      tenantId: TENANT,
      jti: 'access-jti',
    });
    expect(h.keys.getPublicKeys).toHaveBeenCalledWith({ tenantId: TENANT, set: 'rsa-signing' });
    // Exactly these statements, once each (the client row is read for the token check and for the
    // answer), and these settings documents: the list the database grants are written from.
    expect(h.seen.map((s) => `${s.role}: ${s.sql}`).sort()).toEqual([
      "account: SELECT * FROM contact_points WHERE subject_id = ? AND tenant_id = ? AND lifecycle_state = 'active' ORDER BY is_primary DESC, created_at ASC",
      "account: SELECT * FROM identity_accounts WHERE user_id = ? AND tenant_id = ? AND lifecycle_state = 'active' AND directory_publication_state = 'active' LIMIT 1",
      "account: SELECT * FROM identity_subjects WHERE id = ? AND tenant_id = ? AND lifecycle_state = 'active' LIMIT 1",
      'account: SELECT account_type FROM identity_accounts WHERE user_id = ? AND tenant_id = ?',
      'account: SELECT id, role_id, scope_type, scope_target, expires_at, assigned_by, created_at FROM role_assignments WHERE tenant_id = ? AND subject_id = ? AND (expires_at IS NULL OR expires_at > ?)',
      "account: SELECT m.group_id, m.assignment_source, m.source_ref, m.stale_after, NULL AS unknown_groups_json FROM group_memberships m WHERE m.tenant_id = ? AND m.subject_id = ? AND m.lifecycle_state = 'active' AND (m.starts_at IS NULL OR m.starts_at <= ?) AND (m.expires_at IS NULL OR m.expires_at > ?) AND (m.stale_after IS NULL OR m.stale_after > ? OR m.assignment_source = 'dynamic') UNION ALL SELECT NULL, 'publication_record', p.publication_generation, NULL, p.unknown_groups_json FROM dynamic_group_evaluations p WHERE p.tenant_id = ? AND p.eval_kind = 'user_evaluation' AND p.eval_key = ? AND p.publication_generation IS NOT NULL",
      "account: SELECT revocation_generation, revoked_at FROM protocol_release_consents WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND target_id = ?",
      'metadata: SELECT * FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
      'metadata: SELECT * FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
      "metadata: SELECT id FROM \"groups\" WHERE tenant_id = ? AND kind = 'dynamic' AND group_key = 'dynamic:' || id AND lifecycle_state = 'active'",
      "pii: SELECT * FROM account_pii_records WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active' LIMIT 1",
    ]);
    expect([...h.settingsReads].sort()).toEqual([
      'settings:client:tenant-a:client-1:oauth',
      'settings:platform:identity-mapping',
      'settings:platform:oauth',
      'settings:platform:profiles',
      'settings:platform:tokens',
      'settings:tenant:tenant-a:identity-mapping',
      'settings:tenant:tenant-a:oauth',
      'settings:tenant:tenant-a:tokens',
    ]);
    expect(h.unexpected).toEqual([]);
  });

  it('serves the access token sent in a form body', async () => {
    const h = await harness();
    const response = await h.fetch({
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ access_token: await h.token() }).toString(),
    });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      sub: 'user-1',
      name: 'Test User',
      updated_at: 1_700_000_000,
    });
    expect(h.unexpected).toEqual([]);
  });

  it('refuses a revoked token with 401 invalid_token and reads nothing about the account', async () => {
    const jti = 'revoked-jti';
    const h = await harness({ revokedJtis: new Set([jti]) });
    const response = await h.fetch(bearer(await h.token({ jti })));
    expect(response.status).toBe(401);
    expect(response.headers.get('www-authenticate')).toContain('invalid_token');
    expect(await response.json()).toMatchObject({ error: 'invalid_token' });
    expect(h.seen).toEqual([]);
  });

  it('answers 503 and no claims when the revocation state cannot be read', async () => {
    const h = await harness({ revocationFails: true });
    const response = await h.fetch(bearer(await h.token()));
    const text = await response.text();
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(JSON.parse(text)).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'Token state is unavailable',
    });
    expect(text).not.toContain('user-1');
    expect(h.seen).toEqual([]);
  });

  it('answers 503 when the runtime has no revocation store at all', async () => {
    const h = await harness();
    delete (h.env.AUTH_RUNTIME_PORTS as { tokenRevocation?: unknown }).tokenRevocation;
    const response = await h.fetch(bearer(await h.token()));
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
    expect(h.seen).toEqual([]);
  });

  it('refuses a token signed by a key the tenant does not hold', async () => {
    const other = await generateKeyPair('RS256', { extractable: true });
    const jwk = { ...(await exportJWK(other.publicKey)), kid: 'key-1', alg: 'RS256' };
    const h = await harness({ jwks: [jwk] });
    const response = await h.fetch(bearer(await h.token()));
    expect(response.status).toBe(401);
    expect(h.seen).toEqual([]);
  });

  it('refuses a request with no token', async () => {
    const h = await harness();
    const response = await h.fetch();
    expect(response.status).toBe(401);
    expect(h.revocation.isRevoked).not.toHaveBeenCalled();
  });

  describe("the app's identity mapping", () => {
    const MAPPED = {
      ...CLIENT_ROW,
      identity_mapping: JSON.stringify({ fieldMappingSetId: 'set-1' }),
    };
    const UNAVAILABLE = {
      error: 'temporarily_unavailable',
      error_description: 'Identity mapping is temporarily unavailable',
    };
    const unnamedBinding = { tenantId: TENANT, destinationProfileIds: [] };

    it('answers 503 and releases no claims when the runtime has no way to read it', async () => {
      const h = await harness({ client: MAPPED });
      const response = await h.fetch(bearer(await h.token()));
      const text = await response.text();
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(JSON.parse(text)).toEqual(UNAVAILABLE);
      expect(text).not.toContain('user-1');
    });

    it('answers 503 when the mapping port cannot read the set', async () => {
      const loadBinding = vi.fn().mockRejectedValue(new Error('the Admin database is down'));
      const h = await harness({
        client: MAPPED,
        withRole: true,
        extraEnv: { IDENTITY_MAPPING_READ_PORTS: { loadBinding } },
      });
      const response = await h.fetch(bearer(await h.token()));
      const text = await response.text();
      expect(response.status).toBe(503);
      expect(JSON.parse(text)).toEqual(UNAVAILABLE);
      expect(text).not.toContain('user-1');
      // Stopped at the disclosure: the release was not tried.
      expect(loadBinding).toHaveBeenCalledTimes(1);
      expect(loadBinding).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: TENANT, setId: 'set-1' })
      );
    });

    it('answers 503 when the set can be read for the disclosure but not for the release', async () => {
      const loadBinding = vi
        .fn()
        .mockResolvedValueOnce(unnamedBinding)
        .mockRejectedValue(new Error('the Admin database is down'));
      const h = await harness({
        client: MAPPED,
        withRole: true,
        extraEnv: { IDENTITY_MAPPING_READ_PORTS: { loadBinding } },
      });
      const response = await h.fetch(bearer(await h.token()));
      const text = await response.text();
      expect(response.status).toBe(503);
      expect(JSON.parse(text)).toEqual(UNAVAILABLE);
      expect(text).not.toContain('user-1');
      expect(loadBinding).toHaveBeenCalledTimes(2);
    });

    it("still answers a set that is configured wrongly as the app's fault, not as unavailable", async () => {
      const missing = new IdentityMappingResolutionError('set_missing', 'client', 'set-1');
      const h = await harness({
        client: MAPPED,
        extraEnv: {
          IDENTITY_MAPPING_READ_PORTS: { loadBinding: vi.fn().mockRejectedValue(missing) },
        },
      });
      const response = await h.fetch(bearer(await h.token()));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({
        error: 'invalid_client_metadata',
        error_description: 'Client identity mapping configuration is invalid',
      });
    });
  });

  it('refuses a pairwise app where the surface does not mount pairwise subjects', async () => {
    const h = await harness({
      client: { ...CLIENT_ROW, subject_type: 'pairwise' },
      extraEnv: {
        OIDC_PROTOCOL_SURFACE: {
          version: 2,
          endpoints: ['userinfo'],
          grantTypes: [],
          responseTypes: [],
          responseModes: [],
          subjectTypes: ['public'],
          tokenEndpointAuthMethods: [],
          requestObjects: { byValue: false },
          logout: [],
          features: [],
        },
      },
    });
    const response = await h.fetch(bearer(await h.token()));
    const text = await response.text();
    expect(response.status).toBe(400);
    expect(JSON.parse(text)).toEqual({
      error: 'invalid_client_metadata',
      error_description: 'pairwise_subject_unavailable',
    });
    expect(text).not.toContain('Test User');
  });
});
