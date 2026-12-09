import { describe, expect, it } from 'vitest';
import type { CloudflareApiCallResult } from '../core/cloudflare.js';
import type { AuthrimConfig } from '../core/config.js';
import {
  customDomainMessage,
  inspectWorkerCustomDomain,
  plannedWorkerCustomDomains,
  precheckWorkerCustomDomainsForDeploy,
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
    expect(h.calls).toEqual([zonePath(HOST), zonePath('example.com'), DOMAINS]);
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
  const cases: Array<[Partial<CustomDomainCheck>, 'ok' | 'warning', string]> = [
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
