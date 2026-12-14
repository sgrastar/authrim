import { describe, expect, it } from 'vitest';
import type { CloudflareApiCallResult } from '../core/cloudflare.js';
import type { AuthrimConfig } from '../core/config.js';
import {
  assertNoBlockingCustomDomainChecks,
  customDomainMessage,
  inspectWorkerCustomDomain,
  plannedWorkerCustomDomains,
  precheckWorkerCustomDomainsForDeploy,
  routePatternMatchesHostname,
  type CustomDomainCheck,
  type CustomDomainPrecheckDependencies,
  type PlannedCustomDomain,
} from '../core/custom-domain-precheck.js';
import en from '../i18n/locales/en.js';

const ACCOUNT_ID = 'acct-1';
const ZONE_ID = 'zone-1';
const HOST = 'auth.example.com';
const PLANNED: PlannedCustomDomain = {
  hostname: HOST,
  component: 'ar-router',
  workerName: 'prod-ar-router',
};

const zonePath = (name: string) => `zones?name=${name}&account.id=${ACCOUNT_ID}`;
const DOMAINS = `accounts/${ACCOUNT_ID}/workers/domains?hostname=${HOST}`;
const RECORDS = `zones/${ZONE_ID}/dns_records?name=${HOST}&per_page=100`;
const ROUTES = `zones/${ZONE_ID}/workers/routes`;
const ZONE_DOMAINS = `accounts/${ACCOUNT_ID}/workers/domains?zone_id=${ZONE_ID}`;
const PACKS = `zones/${ZONE_ID}/ssl/certificate_packs?status=all&per_page=50`;

type Reply = CloudflareApiCallResult<unknown> | Error;

function response(result: unknown, status = 200, errors?: unknown[]): Reply {
  return {
    kind: 'response',
    status,
    ok: status >= 200 && status < 300,
    data: { success: status >= 200 && status < 300, result, ...(errors ? { errors } : {}) },
  };
}

const zone = (name: string, status = 'active', accountId = ACCOUNT_ID) => ({
  id: ZONE_ID,
  name,
  status,
  account: { id: accountId },
});

/** One reply per path; a path without a reply fails the test. Every call must be a read. */
function harness(replies: Record<string, Reply>, accountId: string | null = ACCOUNT_ID) {
  const calls: string[] = [];
  const deps: CustomDomainPrecheckDependencies = {
    accountId: async () => accountId,
    api: async <T>(path: string, request: { method?: string }, options: { retryMode: string }) => {
      expect(request.method ?? 'GET').toBe('GET');
      expect(options.retryMode).toBe('read');
      calls.push(path);
      const reply = replies[path];
      if (reply === undefined) throw new Error(`unexpected call: ${path}`);
      if (reply instanceof Error) throw reply;
      return reply as CloudflareApiCallResult<T>;
    },
  };
  return { deps, calls };
}

const ZONE_OK = {
  [zonePath(HOST)]: response([]),
  [zonePath('example.com')]: response([zone('example.com')]),
  [ROUTES]: response([]),
};

describe('inspectWorkerCustomDomain', () => {
  it('reports a domain already attached to this Worker, with its certificate', async () => {
    const h = harness({
      ...ZONE_OK,
      [DOMAINS]: response([{ hostname: HOST, service: 'prod-ar-router' }]),
      [PACKS]: response([{ status: 'active', hosts: ['example.com', '*.example.com'] }]),
    });
    await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toEqual({
      ...PLANNED,
      status: 'attached',
      zoneId: ZONE_ID,
      zoneName: 'example.com',
      certificate: 'active',
    });
    // An attached domain has Cloudflare's own record: the DNS records are not read.
    expect(h.calls).not.toContain(RECORDS);
  });

  it('reports a domain attached to another Worker', async () => {
    const h = harness({
      ...ZONE_OK,
      [DOMAINS]: response([{ hostname: HOST, service: 'other-worker' }]),
    });
    const check = await inspectWorkerCustomDomain(PLANNED, h.deps);
    expect(check).toMatchObject({ status: 'attached_elsewhere', otherWorker: 'other-worker' });
    expect(h.calls).toEqual([zonePath(HOST), zonePath('example.com'), ROUTES, DOMAINS]);
  });

  it('reports existing DNS records at a hostname that is not a Worker custom domain', async () => {
    const h = harness({
      ...ZONE_OK,
      [DOMAINS]: response([]),
      [RECORDS]: response([
        { name: HOST, type: 'cname' },
        { name: HOST.toUpperCase(), type: 'A' },
        { name: HOST, type: 'A' },
        { name: HOST, type: 'TXT' },
        { name: `other.${HOST}`, type: 'AAAA' },
      ]),
    });
    const check = await inspectWorkerCustomDomain(PLANNED, h.deps);
    expect(check).toMatchObject({ status: 'dns_conflict', recordTypes: ['A', 'CNAME'] });
    expect(check.certificate).toBeUndefined();
  });

  it('does not count mail and text records at the hostname as a conflict', async () => {
    const h = harness({
      ...ZONE_OK,
      [DOMAINS]: response([]),
      [RECORDS]: response([
        { name: HOST, type: 'MX' },
        { name: HOST, type: 'TXT' },
        { name: HOST, type: 'CAA' },
      ]),
      [PACKS]: response([{ status: 'active', hosts: [HOST] }]),
    });
    await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toMatchObject({
      status: 'available',
      certificate: 'active',
    });
  });

  it('reports a free hostname, and that the certificate comes with the attach', async () => {
    const h = harness({
      ...ZONE_OK,
      [DOMAINS]: response([{ hostname: `x.${HOST}`, service: 'other-worker' }]),
      [RECORDS]: response([]),
      // A wildcard covers one label only: `*.example.org` and `*.a.example.com` do not count.
      [PACKS]: response([{ status: 'active', hosts: ['*.example.org', '*.a.example.com'] }]),
    });
    await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toMatchObject({
      status: 'available',
      certificate: 'none',
    });
  });

  it.each([
    [[{ status: 'pending_validation', hosts: [HOST] }], 'pending'],
    // A pack that will not become active by waiting is not "pending".
    [[{ status: 'expired', hosts: [HOST] }], 'none'],
    [[{ status: 'pending_deletion', hosts: [HOST] }], 'none'],
    [[{ status: 'pending_expiration', hosts: [HOST] }], 'none'],
    [[{ status: 'pending_deployment', hosts: [HOST] }], 'pending'],
    [
      [
        { status: 'validation_timed_out', hosts: [HOST] },
        { status: 'deleted', hosts: [HOST] },
      ],
      'none',
    ],
    [
      [
        { status: 'initializing', hosts: [HOST] },
        { status: 'active', hosts: ['*.example.com'] },
      ],
      'active',
    ],
    [
      Array.from({ length: 50 }, () => ({ status: 'active', hosts: ['unrelated.example'] })),
      'unknown',
    ],
  ])('reads the certificate state from the packs (%#)', async (packs, expected) => {
    const h = harness({
      ...ZONE_OK,
      [DOMAINS]: response([]),
      [RECORDS]: response([]),
      [PACKS]: response(packs),
    });
    const check = await inspectWorkerCustomDomain(PLANNED, h.deps);
    expect(check.status).toBe('available');
    expect(check.certificate).toBe(expected);
  });

  it('keeps the domain result when the certificates cannot be read', async () => {
    const h = harness({
      ...ZONE_OK,
      [DOMAINS]: response([]),
      [RECORDS]: response([]),
      [PACKS]: response(null, 403),
    });
    await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toMatchObject({
      status: 'available',
      certificate: 'unknown',
    });
  });

  it('prefers the most specific zone and stops at a zone that is not active', async () => {
    const h = harness({ [zonePath(HOST)]: response([zone(HOST, 'pending')]) });
    await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toMatchObject({
      status: 'zone_not_active',
      zoneName: HOST,
    });
    expect(h.calls).toEqual([zonePath(HOST)]);
  });

  it('ignores a zone of another account and reports no zone', async () => {
    const h = harness({
      [zonePath(HOST)]: response([]),
      [zonePath('example.com')]: response([zone('example.com', 'active', 'acct-other')]),
    });
    await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toMatchObject({
      status: 'zone_not_found',
    });
  });

  it('does not look at all without an account', async () => {
    const h = harness({}, null);
    await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toMatchObject({
      status: 'not_signed_in',
    });
    expect(h.calls).toEqual([]);
  });

  it.each([
    [{ kind: 'no_token' } as Reply, 'not_signed_in', undefined],
    [response(null, 403), 'forbidden', undefined],
    [response(null, 500, [{ code: 1000, message: 'boom' }]), 'unavailable', '1000: boom'],
    [new Error('socket hang up'), 'unavailable', 'socket hang up'],
  ])('maps a failed read to a status (%#)', async (reply, status, detail) => {
    for (const failing of [zonePath(HOST), DOMAINS, RECORDS]) {
      const h = harness({
        ...ZONE_OK,
        [DOMAINS]: response([]),
        [RECORDS]: response([]),
        [failing]: reply,
      });
      const check = await inspectWorkerCustomDomain(PLANNED, h.deps);
      expect(check.status).toBe(status);
      expect(check.detail).toBe(detail);
    }
  });
});

function config(overrides: Record<string, unknown>): AuthrimConfig {
  return {
    environment: { prefix: 'prod' },
    features: {},
    ...overrides,
  } as unknown as AuthrimConfig;
}

describe('routes of other deployments', () => {
  it('matches hostnames the way a deployed wildcard route was seen to', () => {
    // `vctest.example.com` reached the Worker of `test.example.com`.
    expect(routePatternMatchesHostname('*.test.example.com/*', 'vctest.example.com')).toBe(true);
    expect(routePatternMatchesHostname('*.test.example.com', 'a.test.example.com')).toBe(true);
    expect(routePatternMatchesHostname('*test.example.com/*', 'test.example.com')).toBe(true);
    expect(routePatternMatchesHostname('https://Test.Example.com/api/*', 'test.example.com')).toBe(
      true
    );
    expect(routePatternMatchesHostname('test.example.com/*', 'vctest.example.com')).toBe(false);
    expect(routePatternMatchesHostname('*.test.example.com/*', 'haip.example.com')).toBe(false);
    // The route for all traffic of the zone.
    expect(routePatternMatchesHostname('*/*', 'haip.example.com')).toBe(true);
    expect(routePatternMatchesHostname('', 'haip.example.com')).toBe(false);
  });

  it('reports a route of another environment that would answer the hostname', async () => {
    const planned: PlannedCustomDomain = {
      hostname: 'vctest.example.com',
      component: 'ar-router',
      workerName: 'vctest-ar-router',
      wildcardRoutes: true,
    };
    const h = harness({
      [zonePath('vctest.example.com')]: response([]),
      [zonePath('example.com')]: response([zone('example.com')]),
      [ROUTES]: response([
        { pattern: '*.vctest.example.com/*', script: 'vctest-ar-router' },
        { pattern: '*.other.example.com/*', script: 'other-ar-router' },
        { pattern: 'unbound.example.com/*' },
        { pattern: '*.test.example.com/*', script: 'test-ar-router' },
      ]),
    });
    const check = await inspectWorkerCustomDomain(planned, h.deps);
    expect(check).toMatchObject({
      status: 'route_conflict',
      otherWorker: 'test-ar-router',
      routePattern: '*.test.example.com/*',
      zoneId: ZONE_ID,
    });
    // Nothing else is asked once the hostname is known to be taken.
    expect(h.calls.at(-1)).toBe(ROUTES);
    expect(() => assertNoBlockingCustomDomainChecks([check], {})).toThrow(
      /custom_domain_route_conflict: vctest\.example\.com .*test-ar-router/u
    );
    expect(() =>
      assertNoBlockingCustomDomainChecks([check], { AUTHRIM_SETUP_ALLOW_ROUTE_CONFLICT: '1' })
    ).not.toThrow();
  });

  it('tells environments apart when a name itself contains `-ar-`', async () => {
    const planned: PlannedCustomDomain = {
      hostname: 'preview.test.example.com',
      component: 'ar-router',
      workerName: 'test-ar-preview-ar-router',
    };
    const h = harness({
      [zonePath('preview.test.example.com')]: response([]),
      [zonePath('test.example.com')]: response([]),
      [zonePath('example.com')]: response([zone('example.com')]),
      [ROUTES]: response([{ pattern: '*.test.example.com/*', script: 'test-ar-router' }]),
    });
    await expect(inspectWorkerCustomDomain(planned, h.deps)).resolves.toMatchObject({
      status: 'route_conflict',
      otherWorker: 'test-ar-router',
    });
  });

  it('lets an exact route of its own, or one without a Worker, settle a broader route', async () => {
    for (const exact of [
      { pattern: `${HOST}/*`, script: 'prod-ar-router' },
      { pattern: `${HOST}/*` },
    ]) {
      const h = harness({
        ...ZONE_OK,
        [ROUTES]: response([{ pattern: '*.example.com/*', script: 'edge-logger' }, exact]),
        [DOMAINS]: response([{ hostname: HOST, service: 'prod-ar-router' }]),
        [PACKS]: response([{ status: 'active', hosts: [HOST] }]),
      });
      await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toMatchObject({
        status: 'attached',
      });
    }
    const h = harness({
      ...ZONE_OK,
      [ROUTES]: response([{ pattern: '*/*', script: 'edge-logger' }]),
    });
    await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toMatchObject({
      status: 'route_conflict',
      routePattern: '*/*',
    });
  });

  it('leaves the routes of the same environment alone', async () => {
    const planned: PlannedCustomDomain = {
      hostname: 'admin.prod.example.com',
      component: 'ar-admin-ui',
      workerName: 'prod-ar-admin-ui',
    };
    const domains = `accounts/${ACCOUNT_ID}/workers/domains?hostname=${planned.hostname}`;
    const h = harness({
      [zonePath('admin.prod.example.com')]: response([]),
      [zonePath('prod.example.com')]: response([]),
      [zonePath('example.com')]: response([zone('example.com')]),
      [ROUTES]: response([{ pattern: '*.prod.example.com/*', script: 'prod-ar-router' }]),
      [domains]: response([{ hostname: planned.hostname, service: 'prod-ar-admin-ui' }]),
      [PACKS]: response([{ status: 'active', hosts: ['*.prod.example.com'] }]),
    });
    await expect(inspectWorkerCustomDomain(planned, h.deps)).resolves.toMatchObject({
      status: 'attached',
    });
  });

  it('reports a custom domain of another environment its wildcard routes would take', async () => {
    const planned: PlannedCustomDomain = {
      hostname: 'test.example.com',
      component: 'ar-router',
      workerName: 'test-ar-router',
      wildcardRoutes: true,
    };
    const h = harness({
      [zonePath('test.example.com')]: response([]),
      [zonePath('example.com')]: response([zone('example.com')]),
      [ROUTES]: response([]),
      [ZONE_DOMAINS]: response([
        { hostname: 'test.example.com', service: 'test-ar-router' },
        { hostname: 'admin.test.example.com', service: 'test-ar-admin-ui' },
        { hostname: 'vctest.example.com', service: 'vctest-ar-router' },
      ]),
    });
    const check = await inspectWorkerCustomDomain(planned, h.deps);
    expect(check).toMatchObject({
      status: 'route_shadows_domain',
      otherWorker: 'vctest-ar-router',
      otherHostname: 'vctest.example.com',
    });
    // A warning: the environment that is already there keeps deploying.
    expect(() => assertNoBlockingCustomDomainChecks([check], {})).not.toThrow();
  });

  it('goes on to the other checks when the routes cannot be read', async () => {
    const h = harness({
      ...ZONE_OK,
      [ROUTES]: response(null, 403),
      [DOMAINS]: response([{ hostname: HOST, service: 'prod-ar-router' }]),
      [PACKS]: response([{ status: 'active', hosts: [HOST] }]),
    });
    await expect(inspectWorkerCustomDomain(PLANNED, h.deps)).resolves.toMatchObject({
      status: 'attached',
    });
  });
});

describe('plannedWorkerCustomDomains', () => {
  it('lists the Router and UI hostnames that are attached as custom domains', () => {
    const planned = plannedWorkerCustomDomains(
      config({
        urls: {
          api: { custom: 'https://Auth.Example.com', customDomainBinding: true },
          loginUi: { custom: 'https://login.example.com' },
          adminUi: { custom: 'https://admin.example.com' },
        },
      })
    );
    expect(planned).toEqual([
      { hostname: 'auth.example.com', component: 'ar-router', workerName: 'prod-ar-router' },
      { hostname: 'login.example.com', component: 'ar-login-ui', workerName: 'prod-ar-login-ui' },
      { hostname: 'admin.example.com', component: 'ar-admin-ui', workerName: 'prod-ar-admin-ui' },
    ]);
  });

  it('uses the tenant base domain for the Router in multi-tenant mode', () => {
    const planned = plannedWorkerCustomDomains(
      config({
        tenant: { multiTenant: true, baseDomain: 'example.com' },
        urls: { api: { custom: 'https://auth.example.com', customDomainBinding: true } },
      }),
      ['ar-router']
    );
    expect(planned.map((entry) => entry.hostname)).toEqual(['example.com']);
  });

  it('lists nothing for a route-based API, a UI on the API host, or workers.dev only', () => {
    expect(
      plannedWorkerCustomDomains(
        config({
          urls: {
            api: { custom: 'https://auth.example.com', customDomainBinding: false },
            loginUi: { sameAsApi: true, custom: 'https://auth.example.com' },
            adminUi: { auto: 'https://prod-ar-admin-ui.example.workers.dev' },
          },
        })
      )
    ).toEqual([]);
    expect(plannedWorkerCustomDomains(config({}))).toEqual([]);
  });

  it('leaves out a UI that the configuration turns off', () => {
    const planned = plannedWorkerCustomDomains(
      config({
        components: { loginUi: false, adminUi: true },
        urls: {
          loginUi: { custom: 'https://login.example.com' },
          adminUi: { custom: 'https://admin.example.com' },
        },
      })
    );
    expect(planned.map((entry) => entry.component)).toEqual(['ar-admin-ui']);
  });

  it('counts only the Workers of an update', () => {
    const cfg = config({
      urls: {
        api: { custom: 'https://auth.example.com', customDomainBinding: true },
        loginUi: { custom: 'https://login.example.com' },
      },
    });
    expect(plannedWorkerCustomDomains(cfg, ['ar-auth', 'ar-login-ui'])).toEqual([
      { hostname: 'login.example.com', component: 'ar-login-ui', workerName: 'prod-ar-login-ui' },
    ]);
    expect(plannedWorkerCustomDomains(cfg, [])).toEqual([]);
  });
});

describe('precheckWorkerCustomDomainsForDeploy', () => {
  const cfg = config({
    urls: { api: { custom: 'https://auth.example.com', customDomainBinding: true } },
  });

  it('checks nothing on a resumed deployment', async () => {
    const seen: string[] = [];
    const inspect = async (planned: PlannedCustomDomain): Promise<CustomDomainCheck> => {
      seen.push(planned.hostname);
      return { ...planned, status: 'available' };
    };
    await expect(
      precheckWorkerCustomDomainsForDeploy({ config: cfg, resume: true }, inspect)
    ).resolves.toEqual([]);
    expect(seen).toEqual([]);
  });

  it('reports one hostname given to two Workers without asking Cloudflare', async () => {
    const shared = config({
      urls: {
        api: { custom: 'https://auth.example.com', customDomainBinding: true },
        loginUi: { custom: 'https://auth.example.com' },
      },
    });
    const checks = await precheckWorkerCustomDomainsForDeploy(
      { config: shared, resume: false },
      async () => {
        throw new Error('must not be called');
      }
    );
    expect(checks).toEqual([
      { ...PLANNED, status: 'config_conflict', otherWorker: 'prod-ar-login-ui' },
      {
        hostname: 'auth.example.com',
        component: 'ar-login-ui',
        workerName: 'prod-ar-login-ui',
        status: 'config_conflict',
        otherWorker: 'prod-ar-router',
      },
    ]);
  });

  it('turns a throwing check into `unavailable` instead of failing the deployment', async () => {
    const checks = await precheckWorkerCustomDomainsForDeploy(
      { config: cfg, resume: false },
      async () => {
        throw new Error('boom');
      }
    );
    expect(checks).toEqual([{ ...PLANNED, status: 'unavailable', detail: 'boom' }]);
  });
});

describe('customDomainMessage', () => {
  const base: CustomDomainCheck = { ...PLANNED, status: 'available' };
  const cases: Array<[Partial<CustomDomainCheck>, 'ok' | 'warning' | 'blocking', string]> = [
    [{ status: 'attached', certificate: 'active' }, 'ok', 'attached'],
    [{ status: 'attached', certificate: 'pending' }, 'warning', 'attachedCertificatePending'],
    [{ status: 'attached', certificate: 'none' }, 'warning', 'attachedCertificateMissing'],
    [{ status: 'attached', certificate: 'unknown' }, 'ok', 'attachedCertificateUnknown'],
    [{ status: 'available', certificate: 'active' }, 'ok', 'available'],
    [{ status: 'available', certificate: 'pending' }, 'warning', 'availableCertificatePending'],
    [{ status: 'available', certificate: 'none' }, 'ok', 'availableCertificateOnAttach'],
    [{ status: 'available' }, 'ok', 'availableCertificateUnknown'],
    [{ status: 'attached_elsewhere', otherWorker: 'x' }, 'warning', 'attachedElsewhere'],
    [{ status: 'config_conflict', otherWorker: 'x' }, 'warning', 'configConflict'],
    [{ status: 'dns_conflict', recordTypes: ['A'] }, 'warning', 'dnsConflict'],
    [
      { status: 'route_conflict', otherWorker: 'x', routePattern: '*.x/*' },
      'blocking',
      'routeConflict',
    ],
    [
      { status: 'route_shadows_domain', otherWorker: 'x', otherHostname: 'y.x' },
      'warning',
      'routeShadowsDomain',
    ],
    [{ status: 'zone_not_found' }, 'warning', 'zoneNotFound'],
    [{ status: 'zone_not_active', zoneName: 'example.com' }, 'warning', 'zoneNotActive'],
    [{ status: 'forbidden' }, 'warning', 'forbidden'],
    [{ status: 'not_signed_in' }, 'warning', 'notSignedIn'],
    [{ status: 'unavailable' }, 'warning', 'unavailable'],
    [{ status: 'unavailable', detail: 'HTTP 500' }, 'warning', 'unavailableDetail'],
  ];

  it.each(cases)('maps %j to a message that exists and has its parameters', (extra, level, key) => {
    const message = customDomainMessage({ ...base, ...extra });
    expect(message.level).toBe(level);
    expect(message.key).toBe(`customDomainCheck.${key}`);
    const text = (en as Record<string, string>)[message.key];
    expect(text).toBeTypeOf('string');
    for (const [, name] of text.matchAll(/\{\{(\w+)\}\}/gu)) {
      expect(message.params[name]).toBeTypeOf('string');
    }
  });
});
