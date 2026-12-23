// The preparation phase of a new environment's tenant: its reader (no row is `bootstrapping`, an
// unreadable row is an error that is never cached) and the gate in front of the tenant's routes,
// which answers before anything of the tenant is touched; and the aggregated readiness answer.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import {
  ADMIN,
  freshTenantDatabases,
  freshTenantRuntime,
  ISSUER,
  LOGIN,
  TENANT,
  type FreshTenantDatabases,
} from '../__tests__/fresh-tenant-fixture';
import type { AwsAdminRuntime } from '../admin/admin-env';
import { createAwsSamlRuntime } from '../http-runtime';
import {
  createTenantPhaseReader,
  isTenantEnabled,
  readTenantPhase,
  TENANT_PHASE_UNAVAILABLE,
} from './tenant-phase';

const VERIFY = 'V'.repeat(43);
const HOP = {
  'x-authrim-origin-verify': VERIFY,
  'cloudfront-viewer-address': '198.51.100.7:4433',
};
const WELL_KNOWN = [
  '/.well-known/openid-configuration',
  '/.well-known/jwks.json',
  `/.well-known/webfinger?resource=${encodeURIComponent(`${ISSUER}/`)}&rel=http%3A%2F%2Fopenid.net%2Fspecs%2Fconnect%2F1.0%2Fissuer`,
];

function platform(ready: () => Promise<void> = async () => undefined) {
  const admin: AwsAdminRuntime = {
    config: { profile: 'm0', mode: 'read_only', origin: ADMIN },
    assertReady: vi.fn(ready),
    rateLimit: { check: vi.fn() },
    env: vi.fn(() => ({ ADMIN_API_MODE: 'read_only' }) as never),
    isSetupClosed: vi.fn(async () => true),
    close: vi.fn(async () => {}),
  };
  return { tenantId: TENANT, admin, ingress: { originVerifySecret: VERIFY } };
}

/** Spies on every query of a database adapter. */
function watch(adapter: DatabaseAdapter) {
  return {
    query: vi.spyOn(adapter, 'query'),
    queryOne: vi.spyOn(adapter, 'queryOne'),
    count() {
      return this.query.mock.calls.length + this.queryOne.mock.calls.length;
    },
  };
}

let databases: FreshTenantDatabases;

beforeEach(async () => {
  databases = await freshTenantDatabases();
}, 60_000);

function serve(options: { adminReady?: () => Promise<void>; prepare?: boolean } = {}) {
  const tenant = freshTenantRuntime(databases);
  const runtime = createAwsSamlRuntime({
    tenants: [tenant.runtime],
    platformAdmin: platform(options.adminReady),
    freshIngress: tenant.runtime.freshIngress,
  });
  return { ...tenant, app: runtime.app };
}

describe('the phase reader', () => {
  it('reads no row as bootstrapping, and each stored phase as stored', async () => {
    expect(await readTenantPhase(databases.settingsReader, TENANT)).toBe('bootstrapping');
    for (const phase of ['prepared', 'enabled', 'bootstrapping'] as const) {
      await databases.setPhase(phase);
      expect(await readTenantPhase(databases.settingsReader, TENANT)).toBe(phase);
    }
  });

  it('turns any read failure into one code, never cached, and not enabled', async () => {
    const db = {
      queryOne: vi.fn(async () => {
        throw new Error('connect postgres://reader:secret@db.example.test');
      }),
    } as unknown as DatabaseAdapter;
    await expect(readTenantPhase(db, TENANT)).rejects.toThrow(TENANT_PHASE_UNAVAILABLE);
    const reader = createTenantPhaseReader({ db, tenantId: TENANT });
    await expect(reader.read()).rejects.toThrow(TENANT_PHASE_UNAVAILABLE);
    await expect(reader.read()).rejects.toThrow(TENANT_PHASE_UNAVAILABLE);
    expect(db.queryOne).toHaveBeenCalledTimes(3);
    const onUnavailable = vi.fn();
    expect(await isTenantEnabled(reader, onUnavailable)).toBe(false);
    expect(onUnavailable).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ message: TENANT_PHASE_UNAVAILABLE })
    );
  });

  it('keeps a read phase for its cache lifetime', async () => {
    let now = 0;
    await databases.setPhase('prepared');
    const reader = createTenantPhaseReader({
      db: databases.settingsReader,
      tenantId: TENANT,
      cacheTtlMs: 1_000,
      now: () => now,
    });
    expect(await reader.read()).toBe('prepared');
    await databases.setPhase('enabled');
    expect(await reader.read()).toBe('prepared');
    now += 1_000;
    expect(await reader.read()).toBe('enabled');
  });
});

describe('the phase gate', () => {
  it('refuses every tenant route while bootstrapping, before rate limit, keys or data', async () => {
    await databases.sealKeys();
    await databases.saveReadySettings();
    await databases.saveRegionShard();
    const { app, stateStores, loginFlow } = serve();
    const core = watch(databases.coreEndUser);
    for (const path of WELL_KNOWN) {
      const response = await app.request(`${ISSUER}${path}`, { headers: HOP });
      expect(response.status).toBe(503);
      expect(response.headers.get('cache-control')).toBe('no-store');
      expect(await response.json()).toEqual({
        error: 'temporarily_unavailable',
        error_description: 'tenant_bootstrap_incomplete',
      });
    }
    expect(stateStores.rateLimit.check).not.toHaveBeenCalled();
    expect(core.count()).toBe(0);
    expect(databases.kms.port.unwrapDataKey).not.toHaveBeenCalled();
    expect(loginFlow).not.toHaveBeenCalled();
    // The sign-in endpoints are tenant routes too, refused the same way.
    for (const path of ['/authorize', '/userinfo']) {
      const response = await app.request(`${ISSUER}${path}`, { headers: HOP });
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({
        error_description: 'tenant_bootstrap_incomplete',
      });
    }
    expect(stateStores.rateLimit.check).not.toHaveBeenCalled();
    // A path the runtime does not serve stays a 404, whatever the phase.
    for (const path of ['/introspect', '/saml/idp/metadata'])
      expect((await app.request(`${ISSUER}${path}`, { headers: HOP })).status).toBe(404);
    const ready = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({
      status: 'ready',
      admin: 'ready',
      tenant: 'bootstrapping',
    });
  });

  it('keeps refusing a prepared tenant that is ready', async () => {
    await databases.prepare('prepared');
    const { app, stateStores } = serve();
    const response = await app.request(`${ISSUER}${WELL_KNOWN[0]}`, { headers: HOP });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error_description: 'tenant_bootstrap_incomplete',
    });
    expect(stateStores.rateLimit.check).not.toHaveBeenCalled();
    const ready = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual({
      status: 'ready',
      admin: 'ready',
      tenant: 'bootstrapping',
    });
  });

  it('serves an enabled, ready tenant: discovery, JWKS without encryption keys, readiness', async () => {
    await databases.prepare('enabled');
    const { app, stateStores } = serve();
    const discovery = await app.request(`${ISSUER}${WELL_KNOWN[0]}`, { headers: HOP });
    expect(discovery.status).toBe(200);
    const metadata = await discovery.json<Record<string, unknown>>();
    expect(metadata.issuer).toBe(ISSUER);
    expect(stateStores.rateLimit.check).toHaveBeenCalled();
    const jwks = await app.request(`${ISSUER}${WELL_KNOWN[1]}`, { headers: HOP });
    expect(jwks.status).toBe(200);
    const { keys } = await jwks.json<{ keys: Array<{ use?: string }> }>();
    expect(keys.length).toBeGreaterThan(0);
    expect(keys.every((key) => key.use !== 'enc')).toBe(true);
    const ready = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(ready.status).toBe(200);
    expect(ready.headers.get('cache-control')).toBe('no-store');
    expect(await ready.json()).toEqual({ status: 'ready', admin: 'ready', tenant: 'ready' });
    expect(databases.kms.port.generateDataKey).not.toHaveBeenCalled();
  });

  it('refuses an enabled tenant that is not ready, and reports it unavailable', async () => {
    await databases.prepare('enabled');
    const { app, loginFlow } = serve();
    loginFlow.mockRejectedValue(new Error('aws_login_client_unavailable'));
    const response = await app.request(`${ISSUER}${WELL_KNOWN[0]}`, { headers: HOP });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    expect(text).not.toContain('login_client');
    const ready = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(ready.status).toBe(503);
    expect(ready.headers.get('cache-control')).toBe('no-store');
    expect(await ready.json()).toEqual({
      status: 'unavailable',
      admin: 'ready',
      tenant: 'unavailable',
    });
  });

  it('treats a phase that cannot be read as not enabled', async () => {
    await databases.prepare('enabled');
    const { app, stateStores } = serve();
    databases.adminDb.exec('DROP TABLE admin_coordination_state');
    const response = await app.request(`${ISSUER}${WELL_KNOWN[0]}`, { headers: HOP });
    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({
      error_description: 'tenant_bootstrap_incomplete',
    });
    expect(stateStores.rateLimit.check).not.toHaveBeenCalled();
    const ready = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(ready.status).toBe(503);
    expect(ready.headers.get('cache-control')).toBe('no-store');
    expect(await ready.json()).toEqual({
      status: 'unavailable',
      admin: 'ready',
      tenant: 'unavailable',
    });
    // The console's own answer does not depend on the tenant.
    const admin = await app.request(`${ADMIN}/health/ready`, { headers: HOP });
    expect(admin.status).toBe(200);
    expect(await admin.json()).toEqual({ status: 'ready' });
  });

  it('tells a failed phase read apart from no phase row, and keeps no failure', async () => {
    const { app } = serve();
    const read = vi
      .spyOn(databases.settingsReader, 'queryOne')
      .mockRejectedValueOnce(new Error('connect postgres://reader:secret@db.example.test'));
    const failed = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(failed.status).toBe(503);
    expect(failed.headers.get('cache-control')).toBe('no-store');
    const failedText = await failed.text();
    expect(failedText).not.toContain('postgres');
    expect(JSON.parse(failedText)).toEqual({
      status: 'unavailable',
      admin: 'ready',
      tenant: 'unavailable',
    });
    const fresh = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(fresh.status).toBe(200);
    expect(await fresh.json()).toEqual({
      status: 'ready',
      admin: 'ready',
      tenant: 'bootstrapping',
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('keeps the console available while the tenant is broken', async () => {
    await databases.prepare('enabled');
    databases.coreDb.exec('DROP TABLE core_coordination_state');
    const { app } = serve();
    expect((await app.request(`${ISSUER}${WELL_KNOWN[1]}`, { headers: HOP })).status).toBe(503);
    const admin = await app.request(`${ADMIN}/health/ready`, { headers: HOP });
    expect(admin.status).toBe(200);
    expect(await admin.json()).toEqual({ status: 'ready' });
    const issuer = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(issuer.status).toBe(503);
    expect(await issuer.json()).toMatchObject({ admin: 'ready', tenant: 'unavailable' });
  });

  it('reports the console unavailable first, whatever the tenant', async () => {
    await databases.prepare('enabled');
    const { app } = serve({
      adminReady: async () => {
        throw new Error('admin_down');
      },
    });
    const issuer = await app.request(`${ISSUER}/health/ready`, { headers: HOP });
    expect(issuer.status).toBe(503);
    expect(issuer.headers.get('cache-control')).toBe('no-store');
    expect(await issuer.json()).toEqual({ error: 'temporarily_unavailable' });
  });

  it('serves no tenant route on the login UI host', async () => {
    await databases.prepare('enabled');
    const { app, stateStores } = serve();
    const response = await app.request(`${LOGIN}${WELL_KNOWN[0]}`, { headers: HOP });
    expect(response.status).toBe(404);
    expect(stateStores.rateLimit.check).not.toHaveBeenCalled();
  });
});
