// The login UI's public reads (stage B1) and the passkey enrolment link's three calls (stage B2)
// on a new environment's tenant: the mounts that answer them against the route inventory in both
// directions, and the real handlers behind the real ingress on the fresh tenant fixture, on a
// separate login host and on a login host that is the issuer's.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  generateEnrolmentToken,
  hashEnrolmentToken,
  issueEnrolmentLink,
  readAccountGateSnapshot,
  readEnrolmentLink,
  signLoginUiAssertion,
  type Env,
  type LoginUiAssertionV1,
} from '@authrim/ar-lib-core';
import {
  createLookupBlindIndex,
  type LookupIdentifierRow,
} from '@authrim/ar-lib-core/services/lookup-directory/index';
import {
  commitTenantRuntimeBootstrapWrites,
  readTenantRuntimeBootstrapPhase,
  tenantRuntimeBootstrapPhaseWriteStatement,
} from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { isAwsDiscoveryRoute } from '@authrim/ar-discovery/aws-discovery';
import {
  AWS_OIDC_END_USER_ROUTES,
  fetchAwsOidcEndUser,
  isAwsOidcEndUserRoute,
} from '@authrim/ar-auth/aws-oidc-end-user';
import {
  AWS_PUBLIC_BOOTSTRAP_ROUTES,
  fetchAwsPublicBootstrap,
  isAwsPublicBootstrapRoute,
} from '@authrim/ar-management/aws-public-bootstrap';
import {
  ADMIN,
  FAMILY_ID,
  freshTenantDatabases,
  freshTenantRuntime,
  ISSUER,
  LOGIN,
  oidcManifest,
  PROXY_SECRET,
  TENANT,
  type FreshTenantDatabases,
} from './__tests__/fresh-tenant-fixture';
import { AWS_ACCOUNT_CORE_STORE, AWS_ACCOUNT_PII_STORE } from './admin/admin-account-stores';
import type { AwsAdminRuntime } from './admin/admin-env';
import type { LookupMembershipReader } from './data-runtime';
import { createAwsSamlRuntime } from './http-runtime';
import { AWS_ROUTE_INVENTORY, inventoryForStage, servedApiEntry } from './ingress/route-inventory';
import { AWS_RUNTIME_STAGE } from './stage';

const VERIFY = 'V'.repeat(43);
const VIEWER_IP = '198.51.100.7';
const HOP = {
  'x-authrim-origin-verify': VERIFY,
  'cloudfront-viewer-address': `${VIEWER_IP}:4433`,
};
const ENROLMENT_CALLS = [
  '/api/v1/auth/passkey-enrolment/options',
  '/api/v1/auth/passkey-enrolment/verify',
  '/api/v1/auth/passkey-enrolment/status',
];
const READS = [
  '/api/auth/authentication-methods',
  '/api/auth/tenant-status',
  '/api/auth/discovery',
  '/api/v1/consent-statements/terms_of_service',
];

/** A concrete path for a route or an inventory pattern. */
function concrete(pattern: string): string {
  return pattern.replace(/:[a-z]+/gu, 'sample').replace(/\/\*$/u, '/sample');
}

function mountedAt(method: string, path: string): string[] {
  const mounts: string[] = [];
  if (isAwsDiscoveryRoute(method, path)) mounts.push('discovery');
  if (isAwsPublicBootstrapRoute(method, path)) mounts.push('public-bootstrap');
  if (isAwsOidcEndUserRoute(method, path)) mounts.push('oidc-end-user');
  return mounts;
}

describe('the stage B1 mounts against the route inventory', () => {
  const b1 = AWS_ROUTE_INVENTORY.filter(
    (entry) => entry.role === 'api' && entry.servedFrom === 'B1'
  );

  it('lists the four public reads, forwarded from a separate login host too', () => {
    expect(b1.map((entry) => [entry.pattern, entry.match])).toEqual([
      ['/api/auth/authentication-methods', 'exact'],
      ['/api/auth/tenant-status', 'exact'],
      ['/api/auth/discovery', 'exact'],
      ['/api/v1/consent-statements/*', 'prefix'],
    ]);
    // Ahead of the broader API pattern, which a path would otherwise fall under first.
    const broader = AWS_ROUTE_INVENTORY.findIndex((item) => item.pattern === '/api/*');
    for (const entry of b1) {
      expect(entry.aws).toBe('supported');
      expect(entry.origin).toBe('api');
      expect(entry.servedOnSeparateLoginHost).toBe(true);
      expect(AWS_ROUTE_INVENTORY.indexOf(entry)).toBeLessThan(broader);
    }
  });

  it('mounts every stage B1 API entry, with GET, at exactly one entrypoint', () => {
    for (const entry of b1) {
      const path = concrete(entry.pattern);
      expect(mountedAt('GET', path), path).toHaveLength(1);
      expect(mountedAt('OPTIONS', path), path).toHaveLength(1);
      expect(servedApiEntry(path, 'B1')).toBe(entry);
      expect(servedApiEntry(path, 'A')).toBeUndefined();
    }
  });

  it('serves every mounted read at B1 under a B1 entry, and nothing but GET and OPTIONS', () => {
    // The sign-in routes of a later stage are checked against their own entries below.
    const routes = [...AWS_PUBLIC_BOOTSTRAP_ROUTES, ...AWS_OIDC_END_USER_ROUTES].filter(
      (route) =>
        route.startsWith('GET ') &&
        servedApiEntry(concrete(route.split(' ')[1]), 'B1') !== undefined
    );
    expect(routes).toHaveLength(4);
    for (const route of routes) {
      const [method, pattern] = route.split(' ');
      expect(method).toBe('GET');
      const path = concrete(pattern);
      expect(servedApiEntry(path, 'B1')?.servedFrom, path).toBe('B1');
      for (const other of ['POST', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
        expect(mountedAt(other, path), `${other} ${path}`).toEqual([]);
    }
    // Every API path the stage serves is mounted somewhere, except readiness (its own answer).
    for (const entry of inventoryForStage('B1')) {
      if (entry.role !== 'api' || entry.pattern === '/health/ready') continue;
      expect(mountedAt('GET', concrete(entry.pattern)), entry.pattern).toHaveLength(1);
    }
  });

  it('mounts the three enrolment calls at B2, POST only, under the one B2 entry', () => {
    const b2 = AWS_ROUTE_INVENTORY.filter(
      (entry) => entry.role === 'api' && entry.servedFrom === 'B2'
    );
    expect(b2.map((entry) => [entry.pattern, entry.match])).toEqual([
      ['/api/v1/auth/passkey-enrolment/*', 'prefix'],
    ]);
    const [entry] = b2;
    expect(entry.servedOnSeparateLoginHost).toBe(true);
    expect(AWS_ROUTE_INVENTORY.indexOf(entry)).toBeLessThan(
      AWS_ROUTE_INVENTORY.findIndex((item) => item.pattern === '/api/*')
    );
    const posts = [...AWS_PUBLIC_BOOTSTRAP_ROUTES, ...AWS_OIDC_END_USER_ROUTES].filter(
      (route) => !route.startsWith('GET ') && route.includes('/passkey-enrolment/')
    );
    expect(posts).toEqual(ENROLMENT_CALLS.map((path) => `POST ${path}`));
    for (const path of ENROLMENT_CALLS) {
      expect(mountedAt('POST', path), path).toEqual(['oidc-end-user']);
      expect(mountedAt('OPTIONS', path), path).toEqual(['oidc-end-user']);
      for (const other of ['GET', 'PUT', 'PATCH', 'DELETE', 'HEAD'])
        expect(mountedAt(other, path), `${other} ${path}`).toEqual([]);
      expect(servedApiEntry(path, 'B2')).toBe(entry);
      expect(servedApiEntry(path, 'B1')).toBeUndefined();
    }
    for (const path of [
      '/api/v1/auth/passkey-enrolment',
      '/api/v1/auth/passkey-enrolment/',
      '/api/v1/auth/passkey-enrolment/register',
      '/api/v1/auth/passkey-enrolment/options/x',
    ])
      expect(mountedAt('POST', path), path).toEqual([]);
  });

  it('serves every sign-in route of the end-user mount from the C inventory, and none before', () => {
    const signIn = AWS_OIDC_END_USER_ROUTES.filter(
      (route) => !route.includes('/passkey-enrolment/') && !route.includes('/consent-statements/')
    );
    expect(signIn).toHaveLength(28);
    for (const route of signIn) {
      const path = concrete(route.split(' ')[1]);
      expect(servedApiEntry(path, 'C'), route).toBeDefined();
      expect(servedApiEntry(path, 'B2'), route).toBeUndefined();
      expect(mountedAt(route.split(' ')[0], path), route).toEqual(['oidc-end-user']);
    }
  });

  it('refuses the neighbours of the mounted routes', () => {
    for (const [method, path] of [
      ['POST', '/api/auth/discovery'],
      ['GET', '/api/auth/discovery/grant'],
      ['POST', '/api/auth/discovery/grant'],
      ['POST', '/api/auth/discovery/email/start'],
      ['GET', '/api/auth/discovery/'],
      ['GET', '/api/v1/consent-statements'],
      ['GET', '/api/v1/consent-statements/'],
      ['GET', '/api/v1/consent-statements/a/b'],
      ['GET', '/api/v1/consent-statements/%74erms'],
      ['GET', '/api/sessions/status/'],
      ['GET', '/auth/login-challenge/'],
      ['GET', '/authorize/'],
      ['POST', '/api/v1/auth/direct/token'],
    ])
      expect(mountedAt(method, path), `${method} ${path}`).toEqual([]);
  });

  it('refuses outside its set, and without the runtime ports, before any handler runs', async () => {
    const context = {} as ExecutionContext;
    const call = async (
      fetcher: typeof fetchAwsPublicBootstrap,
      method: string,
      url: string,
      env: Env
    ) => {
      const response = await fetcher(new Request(url, { method }), env, context);
      return { status: response.status, body: await response.json() };
    };
    const bare = {} as Env;
    expect(
      await call(fetchAwsPublicBootstrap, 'POST', `${ISSUER}/api/auth/discovery`, bare)
    ).toEqual({ status: 404, body: { error: 'not_found' } });
    expect(
      await call(fetchAwsOidcEndUser, 'POST', `${ISSUER}/api/v1/auth/direct/token`, bare)
    ).toEqual({
      status: 404,
      body: { error: 'not_found' },
    });
    for (const [fetcher, path] of [
      [fetchAwsPublicBootstrap, '/api/auth/discovery'],
      [fetchAwsOidcEndUser, '/api/v1/consent-statements/terms'],
    ] as const) {
      expect(await call(fetcher, 'GET', `${ISSUER}${path}`, bare)).toEqual({
        status: 503,
        body: {
          error: 'temporarily_unavailable',
          error_description: 'runtime_data_ports_unavailable',
        },
      });
      const dataOnly = { RUNTIME_DATA_PORTS: {} } as unknown as Env;
      expect(await call(fetcher, 'GET', `${ISSUER}${path}`, dataOnly)).toEqual({
        status: 503,
        body: {
          error: 'temporarily_unavailable',
          error_description: 'auth_runtime_ports_unavailable',
        },
      });
    }
  });
});

function platform() {
  const admin: AwsAdminRuntime = {
    config: { profile: 'm0', mode: 'read_only', origin: ADMIN },
    assertReady: vi.fn(async () => undefined),
    rateLimit: { check: vi.fn() },
    env: vi.fn(() => ({ ADMIN_API_MODE: 'read_only' }) as never),
    isSetupClosed: vi.fn(async () => true),
    close: vi.fn(async () => {}),
  };
  return { tenantId: TENANT, admin, ingress: { originVerifySecret: VERIFY } };
}

let databases: FreshTenantDatabases;
let outbound: { mockRestore(): void };

beforeEach(async () => {
  databases = await freshTenantDatabases();
  outbound = vi.spyOn(globalThis, 'fetch').mockImplementation(() => {
    throw new Error('unexpected outbound fetch');
  });
}, 60_000);

afterEach(() => {
  // Nothing these routes answer reaches beyond the tenant's own stores.
  expect(outbound).not.toHaveBeenCalled();
  outbound.mockRestore();
});

/** The tenant behind the real ingress; `loginOnIssuer` puts the login UI on the issuer host. */
function serve(loginOnIssuer = false) {
  const loginUiOrigin = loginOnIssuer ? ISSUER : LOGIN;
  const tenant = freshTenantRuntime(databases, { manifest: oidcManifest({ loginUiOrigin }) });
  const runtime = createAwsSamlRuntime({
    tenants: [tenant.runtime],
    platformAdmin: platform(),
    freshIngress: tenant.runtime.freshIngress,
  });
  return { ...tenant, app: runtime.app };
}

/** Record the enabled phase for a deployment whose login UI is on the issuer host. */
async function enableWithLoginOnIssuer() {
  const current = await readTenantRuntimeBootstrapPhase(databases.settingsReader, TENANT);
  const at = 1_900_000_000_000;
  await commitTenantRuntimeBootstrapWrites(databases.settingsReader, {
    writes: [
      tenantRuntimeBootstrapPhaseWriteStatement({
        tenantId: TENANT,
        phase: 'enabled',
        value: {
          formatVersion: 1,
          surfaceStage: AWS_RUNTIME_STAGE,
          preparedAt: at,
          enabledAt: at,
          deployment: { issuerOrigin: ISSUER, loginUiOrigin: ISSUER, tokenFamilyId: FAMILY_ID },
        },
        now: at,
        expectedVersion: current?.version ?? null,
      }),
    ],
  });
}

/** A published statement in Core, as the admin console leaves it. */
function seedStatement() {
  const now = 1_800_000_000;
  databases.coreDb
    .prepare(
      `INSERT INTO consent_statements (id, tenant_id, slug, category, created_at, updated_at)
       VALUES ('statement_terms', ?, 'terms_of_service', 'terms_of_service', ?, ?)`
    )
    .run(TENANT, now, now);
  databases.coreDb
    .prepare(
      `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, effective_at,
                                               is_current, status, content_type,
                                               localizations_json, created_at, updated_at)
       VALUES ('version_terms_1', ?, 'statement_terms', '20260701', ?, 1, 'active', 'inline', ?,
               ?, ?)`
    )
    .run(
      TENANT,
      now,
      JSON.stringify({
        en: { title: 'Terms', description: 'The terms', inline_content: 'Be kind.' },
      }),
      now,
      now
    );
}

type Served = ReturnType<typeof serve>['app'];

async function expectAnswers(app: Served, origin: string) {
  const methods = await app.request(`${origin}/api/auth/authentication-methods`, {
    headers: HOP,
  });
  expect(methods.status).toBe(200);
  const methodsBody = await methods.json<{
    methods: { passkey: { enabled: boolean; loginEnabled: boolean } };
  }>();
  expect(methodsBody.methods.passkey).toMatchObject({ enabled: true, loginEnabled: true });

  const status = await app.request(`${origin}/api/auth/tenant-status`, { headers: HOP });
  expect(status.status).toBe(200);
  expect(status.headers.get('cache-control')).toBe('no-store');
  expect(await status.json()).toEqual({ status: 'unavailable' });

  const discovery = await app.request(`${origin}/api/auth/discovery`, { headers: HOP });
  expect(discovery.status).toBe(200);
  expect(await discovery.json()).toMatchObject({
    single_tenant_mode: true,
    is_common_entry_host: false,
    // Tells the discovery page that an invitation link is this host's own tenant's.
    invitation_tenant: 'host_tenant',
    default_candidate: { tenant_id: TENANT, tenant_code: TENANT, source: 'tenant_slug' },
  });

  const statement = await app.request(`${origin}/api/v1/consent-statements/terms_of_service`, {
    headers: HOP,
  });
  expect(statement.status).toBe(200);
  expect(await statement.json()).toMatchObject({
    slug: 'terms_of_service',
    title: 'Terms',
    content_type: 'inline',
    inline_content: 'Be kind.',
    version: { version: '20260701', is_current: true },
  });
  const missing = await app.request(`${origin}/api/v1/consent-statements/missing`, {
    headers: HOP,
  });
  expect(missing.status).toBe(404);
  expect(await missing.json()).toMatchObject({ error: 'not_found' });
}

describe('the public reads on the fresh tenant', () => {
  it('answers each read from the real handlers on the issuer host and a separate login host', async () => {
    await databases.prepare();
    seedStatement();
    const { app } = serve();
    await expectAnswers(app, ISSUER);
    await expectAnswers(app, LOGIN);
    // The console host serves none of them.
    for (const path of READS)
      expect((await app.request(`${ADMIN}${path}`, { headers: HOP })).status, path).toBe(404);
  });

  it('answers each read where the login UI is on the issuer host', async () => {
    await databases.prepare();
    await enableWithLoginOnIssuer();
    seedStatement();
    const { app } = serve(true);
    await expectAnswers(app, ISSUER);
  });

  it('points the discovery entry at the configured login host', async () => {
    await databases.prepare();
    const { app } = serve();
    const response = await app.request(`${LOGIN}/api/auth/discovery`, { headers: HOP });
    const body = await response.json<{ default_candidate: { login_url: string } }>();
    expect(body.default_candidate.login_url).toBe(`${LOGIN}/login`);
  });

  it('answers the preflight of each read through the apps', async () => {
    await databases.prepare();
    const { app } = serve();
    for (const path of READS) {
      const response = await app.request(`${LOGIN}${path}`, {
        method: 'OPTIONS',
        headers: { ...HOP, origin: LOGIN, 'access-control-request-method': 'GET' },
      });
      expect(response.status, path).toBe(204);
    }
  });

  it('refuses every unserved neighbour with 404 on both layouts, before the tenant is touched', async () => {
    // Whatever the phase: an unserved path never reaches the phase, readiness or data.
    await databases.prepare();
    for (const loginOnIssuer of [false, true]) {
      const { app, runtime, stateStores } = serve(loginOnIssuer);
      const ready = vi.spyOn(runtime, 'assertReady');
      for (const origin of new Set([ISSUER, loginOnIssuer ? ISSUER : LOGIN]))
        for (const [method, path] of [
          ['POST', '/api/auth/discovery'],
          ['GET', '/api/auth/discovery/grant'],
          ['POST', '/api/auth/discovery/grant'],
          ['POST', '/api/auth/discovery/email/start'],
          ['GET', '/api/v1/consent-statements'],
          ['GET', '/api/v1/consent-statements/a/b'],
          ['POST', '/api/v1/consent-statements/terms_of_service'],
          ['POST', '/api/auth/authentication-methods'],
          ['GET', '/api/sessions/status/'],
          ['GET', '/auth/login-challenge/'],
          ['GET', '/authorize/'],
          ['POST', '/api/v1/auth/direct/token'],
          ['GET', '/api/v1/login/interactions/abc'],
          ['GET', '/api/auth/passkey/options'],
        ]) {
          const response = await app.request(`${origin}${path}`, { method, headers: HOP });
          expect(response.status, `${method} ${origin}${path}`).toBe(404);
          expect(await response.json()).toEqual({ error: 'not_found' });
        }
      expect(ready).not.toHaveBeenCalled();
      expect(stateStores.rateLimit.check).not.toHaveBeenCalled();
    }
  });

  it('refuses every read with 503 until the tenant is enabled, before any limit or data', async () => {
    await databases.prepare('prepared');
    const { app, stateStores } = serve();
    for (const origin of [ISSUER, LOGIN])
      for (const path of READS) {
        const response = await app.request(`${origin}${path}`, { headers: HOP });
        expect(response.status, path).toBe(503);
        expect(response.headers.get('cache-control')).toBe('no-store');
        expect(await response.json()).toEqual({
          error: 'temporarily_unavailable',
          error_description: 'tenant_bootstrap_incomplete',
        });
      }
    expect(stateStores.rateLimit.check).not.toHaveBeenCalled();
  });
});

describe('the login UI statement on a separate login host', () => {
  const STATEMENT_IP = '192.0.2.44';

  async function signedFor(path: string, overrides: Partial<LoginUiAssertionV1> = {}) {
    return signLoginUiAssertion(PROXY_SECRET, {
      v: 1,
      hostRole: 'login',
      publicHost: new URL(LOGIN).host,
      hostBrowserOrigin: LOGIN,
      presentedOrigin: { kind: 'absent' },
      method: 'GET',
      target: path,
      ts: Date.now(),
      clientIp: STATEMENT_IP,
      ...overrides,
    });
  }

  /** The client address each rate-limited read was counted under. */
  function countedIps(check: { mock: { calls: unknown[][] } }): string[] {
    return check.mock.calls.map((call) => {
      const key = (call[0] as { key: string }).key;
      return key.slice(key.lastIndexOf(':') + 1);
    });
  }

  it('is accepted when signed for the request: the address it names is the client', async () => {
    await databases.prepare();
    seedStatement();
    const { app, stateStores } = serve();
    for (const path of [
      '/api/auth/authentication-methods',
      '/api/auth/discovery',
      '/api/v1/consent-statements/terms_of_service',
    ]) {
      stateStores.rateLimit.check.mockClear();
      const response = await app.request(`${LOGIN}${path}`, {
        headers: { ...HOP, 'x-authrim-login-ui-assertion': await signedFor(path) },
      });
      expect(response.status, path).toBe(200);
      expect(countedIps(stateStores.rateLimit.check), path).toEqual([STATEMENT_IP]);
    }
  });

  it('is not needed: without one, or with one for another request, the viewer address is used', async () => {
    await databases.prepare();
    const { app, stateStores } = serve();
    const path = '/api/auth/authentication-methods';
    for (const headers of [
      HOP,
      { ...HOP, 'x-authrim-login-ui-assertion': await signedFor('/api/auth/discovery') },
      { ...HOP, 'x-authrim-login-ui-assertion': await signedFor(path, { method: 'POST' }) },
      { ...HOP, 'x-authrim-login-ui-assertion': 'not-a-statement' },
    ]) {
      stateStores.rateLimit.check.mockClear();
      const response = await app.request(`${LOGIN}${path}`, { headers });
      expect(response.status).toBe(200);
      expect(countedIps(stateStores.rateLimit.check)).toEqual([VIEWER_IP]);
    }
  });
});

describe('the login UI on the issuer host beside a login host of its own', () => {
  const path = '/api/v1/login/interactions/start';

  it('accepts a sign-in call from a page on the issuer host, and none from a foreign origin', async () => {
    await databases.prepare();
    const { app } = serve();
    const start = (host: string, origin: string) =>
      app.request(`${host}${path}`, {
        method: 'POST',
        headers: { ...HOP, origin, 'content-type': 'application/json' },
        body: '{}',
      });
    for (const origin of [ISSUER, LOGIN])
      expect((await start(ISSUER, origin)).status, origin).toBe(200);
    for (const origin of ['https://evil.example.test', ADMIN, 'null'])
      expect((await start(ISSUER, origin)).status, origin).toBe(403);
  });

  it("counts the login UI server's calls there under the visitor it vouches for", async () => {
    await databases.prepare();
    const { app, stateStores } = serve();
    const target = '/api/auth/authentication-methods';
    const statement = await signLoginUiAssertion(PROXY_SECRET, {
      v: 1,
      hostRole: 'login',
      publicHost: new URL(ISSUER).host,
      hostBrowserOrigin: ISSUER,
      presentedOrigin: { kind: 'absent' },
      method: 'GET',
      target,
      ts: Date.now(),
      clientIp: '192.0.2.44',
    });
    const response = await app.request(`${ISSUER}${target}`, {
      headers: { ...HOP, 'x-authrim-login-ui-assertion': statement },
    });
    expect(response.status).toBe(200);
    const [[counted]] = stateStores.rateLimit.check.mock.calls as unknown as [[{ key: string }]];
    expect(counted.key).toMatch(/:192\.0\.2\.44$/u);
  });
});

describe('the passkey enrolment calls on the fresh tenant', () => {
  const USER_ID = 'user-1';
  const ACCOUNT_ID = `account:${USER_ID}`;
  const KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };
  const ROUTE = {
    schemaVersion: 1,
    accountRouteGeneration: 1,
    residencyPolicyId: 'default',
    targets: [AWS_ACCOUNT_CORE_STORE, AWS_ACCOUNT_PII_STORE].map((store) => ({
      dataRole: store.dataRole,
      residencyPartition: store.residencyPartition,
      shardId: store.shardId,
      bindingRef: store.bindingRef,
      requiredBindingRouteGeneration: store.routeGeneration,
    })),
  };

  /** The account's one live Lookup row, as the Lookup database would hold it. */
  async function membership(): Promise<LookupMembershipReader> {
    const index = await createLookupBlindIndex('account_id', ACCOUNT_ID, KEY);
    const row: LookupIdentifierRow = {
      virtual_bucket: index.virtualBucket,
      index_kind: index.indexKind,
      normalization_version: index.normalizationVersion,
      hmac_key_generation: index.hmacKeyGeneration,
      identifier_blind_digest: index.digest,
      tenant_id: TENANT,
      account_id: ACCOUNT_ID,
      route_schema_version: ROUTE.schemaVersion,
      account_route_generation: ROUTE.accountRouteGeneration,
      required_binding_route_generation: 1,
      residency_policy_id: ROUTE.residencyPolicyId,
      route_projection_json: JSON.stringify(ROUTE),
      tenant_lifecycle_state: 'active',
      runtime_route_status: 'active',
      lifecycle_state: 'active',
    };
    return {
      activeRows: async (_tenantId, wanted) =>
        wanted.digest === index.digest && wanted.indexKind === index.indexKind ? [row] : [],
      coreRouteGeneration: async () => ROUTE.accountRouteGeneration,
    };
  }

  /** The tenant with one end user, behind the real ingress. */
  async function serveWithUser(loginOnIssuer = false) {
    const loginUiOrigin = loginOnIssuer ? ISSUER : LOGIN;
    databases.coreDb
      .prepare(
        `INSERT INTO identity_accounts
           (id, tenant_id, user_id, account_type, lifecycle_state, metadata_json,
            directory_publication_state, account_route_generation, created_at, updated_at)
         VALUES (?, ?, ?, 'user', 'active', '{"status":"active","lifecycle_version":1}',
                 'active', 1, 1, 1)`
      )
      .run(ACCOUNT_ID, TENANT, USER_ID);
    databases.piiDb
      .prepare(
        `INSERT INTO account_pii_records
           (tenant_id, account_id, user_id, subject_id, email, created_at, updated_at)
         VALUES (?, ?, ?, 'subject-1', 'a@example.test', 1, 1)`
      )
      .run(TENANT, ACCOUNT_ID, USER_ID);
    const tenant = freshTenantRuntime(databases, {
      manifest: oidcManifest({ loginUiOrigin }),
      lookupMembershipReader: await membership(),
    });
    const runtime = createAwsSamlRuntime({
      tenants: [tenant.runtime],
      platformAdmin: platform(),
      freshIngress: tenant.runtime.freshIngress,
    });
    return { ...tenant, app: runtime.app, loginUiOrigin };
  }

  /** An issued link for the user, as the Admin API leaves it (Core written directly here). */
  async function issueLink(loginOrigin: string): Promise<string> {
    const account = await readAccountGateSnapshot(databases.coreEndUser, TENANT, USER_ID);
    if (!account) throw new Error('test account missing');
    const token = generateEnrolmentToken();
    const issued = await issueEnrolmentLink(databases.coreEndUser, {
      tenantId: TENANT,
      userId: USER_ID,
      operationId: crypto.randomUUID(),
      now: Date.now(),
      ttlSeconds: 3600,
      tokenSha256: await hashEnrolmentToken(token),
      issuedBy: 'admin-1',
      issuerEnvironmentId: 'env-1',
      allowAdditional: false,
      loginOrigin,
      rpId: new URL(loginOrigin).hostname,
      observed: {
        account,
        link: await readEnrolmentLink(databases.coreEndUser, TENANT, USER_ID),
      },
    });
    if (!issued.ok) throw new Error(`issue refused: ${issued.reason}`);
    return token;
  }

  const post = (app: Served, url: string, body: unknown, headers: Record<string, string>) =>
    app.request(url, {
      method: 'POST',
      headers: { ...HOP, 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    });

  it.each([
    ['a separate login host', false],
    ['a login UI on the issuer host', true],
  ])(
    'answers options from the login origin on %s, with the PII audit port refused',
    async (_name, loginOnIssuer) => {
      await databases.prepare();
      if (loginOnIssuer) await enableWithLoginOnIssuer();
      const { app, runtime, stateStores, loginUiOrigin } = await serveWithUser(loginOnIssuer);
      const storeChallenge = vi.mocked(stateStores.state.storeChallenge);
      storeChallenge.mockResolvedValue(true);
      // The fresh tenant never offers the PII audit port; options needs none.
      await expect(
        runtime.env.RUNTIME_DATA_PORTS?.resolveAccountPiiForAudit({
          tenantId: TENANT,
          accountId: ACCOUNT_ID,
        })
      ).rejects.toThrow('account_pii_unavailable');
      const token = await issueLink(loginUiOrigin);
      const response = await post(
        app,
        `${loginUiOrigin}/api/v1/auth/passkey-enrolment/options`,
        { userId: USER_ID, token },
        { origin: loginUiOrigin }
      );
      expect(response.status).toBe(200);
      expect(response.headers.get('cache-control')).toBe('no-store');
      const body = await response.json<{
        challengeId: string;
        options: { rp: { id: string } };
      }>();
      expect(body.challengeId).toMatch(/^[0-9a-f-]{36}$/u);
      expect(body.options.rp.id).toBe(new URL(loginUiOrigin).hostname);
      // The challenge is kept for the ceremony, bound to the link and the login origin.
      expect(storeChallenge).toHaveBeenCalledTimes(1);
      expect(storeChallenge.mock.calls[0][0]).toMatchObject({
        tenantId: TENANT,
        userId: USER_ID,
        metadata: { accountId: ACCOUNT_ID, origin: loginUiOrigin, linkVersion: 1 },
      });
    }
  );

  it.each([
    ['a separate login host', false],
    ['a login UI on the issuer host', true],
  ])(
    'refuses each call from a foreign or absent Origin on %s with 403, before any limit',
    async (_name, loginOnIssuer) => {
      await databases.prepare();
      if (loginOnIssuer) await enableWithLoginOnIssuer();
      const { app, stateStores, loginUiOrigin } = await serveWithUser(loginOnIssuer);
      for (const path of ENROLMENT_CALLS)
        for (const headers of [
          { origin: 'https://evil.example.test' },
          { origin: ADMIN },
          ...(loginOnIssuer ? [] : [{ origin: ISSUER }]),
          {},
        ] as Record<string, string>[]) {
          const response = await post(
            app,
            `${loginUiOrigin}${path}`,
            { userId: USER_ID, token: 'x' },
            headers
          );
          expect(response.status, `${path} ${JSON.stringify(headers)}`).toBe(403);
        }
      expect(stateStores.rateLimit.check).not.toHaveBeenCalled();
    }
  );

  it('serves none of the calls on the console host', async () => {
    await databases.prepare();
    const { app } = await serveWithUser();
    for (const path of ENROLMENT_CALLS) {
      const response = await post(app, `${ADMIN}${path}`, {}, { origin: ADMIN });
      expect(response.status, path).toBe(404);
    }
  });
});
