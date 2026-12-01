import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { ClientRepository, getClient, type Env } from '@authrim/ar-lib-core';
import { relatedWebAuthnRpId } from '@authrim/ar-lib-core/utils/webauthn-related-origins';
import { isRegisteredClientOrigin } from '@authrim/ar-lib-core/utils/registered-client-origin';
import { openCoreStore } from '../../packages/ar-management/src/__tests__/helpers/core-schema-sqlite';
const seams = vi.hoisted(() => ({ context: vi.fn(), gate: vi.fn() }));
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  createAuthContextFromHono: seams.context,
  createAuditLogFromContext: vi.fn(),
  publishEvent: vi.fn(async () => undefined),
  invalidateClientCache: vi.fn(),
  invalidateWebOriginRegistryCache: vi.fn(),
  putClient: vi.fn(),
}));
vi.mock('../../packages/ar-management/src/admin-step-up-gate', () => ({
  requireAdminStepUp: seams.gate,
}));
vi.mock('../../packages/ar-management/src/redirect-uri-policy', () => ({
  redirectUriRefusedByPolicy: async () => null,
  REDIRECT_URI_POLICY_DESCRIPTION: '',
}));
vi.mock('../../packages/ar-management/src/admin-shared', async (original) => ({
  ...(await original<typeof import('../../packages/ar-management/src/admin-shared')>()),
  scheduleAdminAuditLog: vi.fn(),
}));
vi.mock(
  '../../packages/ar-management/src/admin-operation-audit',
  () => import('../../packages/ar-management/src/__tests__/helpers/legacy-admin-audit-shim')
);
vi.mock('../../packages/ar-management/src/tenant-alias-directory', () => ({
  resolveTenantDiscoveryAliasDirectoryInput: async () => ({}),
  ensureActiveTenantDiscoveryAliasDirectory: vi.fn(),
}));
import {
  adminClientCreateHandler,
  adminClientUpdateHandler,
  adminClientGetHandler,
} from '../../packages/ar-management/src/admin-clients';
import { webauthnRelatedOriginsHandler } from '../../packages/ar-discovery/src/webauthn-related-origins';

let store: ReturnType<typeof openCoreStore>;
let app: Hono<{ Bindings: Env; Variables: { tenantId: string } }>;
const env = {
  ISSUER_URL: 'https://auth.example.com',
  SETTINGS: { get: async () => null },
  CLIENTS_CACHE: {
    get: async () => null,
    put: async () => undefined,
    delete: async () => undefined,
  },
} as unknown as Env;
const request = (path: string, method = 'GET', body?: object, tenant = 'a') =>
  app.request(
    path,
    {
      method,
      headers: { 'Content-Type': 'application/json', 'X-Test-Tenant': tenant },
      ...(body ? { body: JSON.stringify(body) } : {}),
    },
    env
  );
const clientResponse = (response: Response) =>
  response.json<{ client: { client_id: string; webauthn_related_origins: string[] } }>();
const create = (extra = {}) =>
  request('/clients', 'POST', {
    enabled: false,
    client_name: 'RP',
    application_type: 'spa',
    token_endpoint_auth_method: 'none',
    require_pkce: true,
    redirect_uris: ['https://app.example.net/callback'],
    ...extra,
  });
beforeEach(() => {
  store = openCoreStore('a');
  store.db
    .prepare(
      "INSERT INTO tenants (id,tenant_code,tenant_key,name,created_at,updated_at) VALUES ('b','b','b','B',1,1)"
    )
    .run();
  seams.context.mockImplementation((_c: unknown, tenant: string) => ({
    coreAdapter: store.adapter,
    repositories: { client: new ClientRepository(store.adapter, tenant) },
  }));
  seams.gate.mockResolvedValue(null);
  app = new Hono();
  app.use('*', async (c, next) => {
    c.set('tenantId', c.req.header('X-Test-Tenant') ?? 'a');
    await next();
  });
  app.post('/clients', adminClientCreateHandler);
  app.put('/clients/:id', adminClientUpdateHandler);
  app.get('/clients/:id', adminClientGetHandler);
  app.get('/.well-known/webauthn', webauthnRelatedOriginsHandler);
});
afterEach(() => store.db.close());

describe('RP settings to the public ROR contract through real SQL', () => {
  it.runIf(process.env.AUTHRIM_SDK_BROWSER === '1')(
    'shares real browser credentials across the published related origin and revokes opt-out',
    async () => {
      const created = await create({
        enabled: true,
        webauthn_related_origins: ['https://app.test'],
      });
      expect(created.status, await created.clone().text()).toBe(201);
      const id = (await clientResponse(created)).client.client_id;
      const metadata = await getClient(env, 'a', id, store.adapter);
      const rpId = relatedWebAuthnRpId(
        'https://auth.test',
        'https://app.test',
        metadata?.webauthn_related_origins
      );
      const { relatedOriginBrowser } = await import('../helpers/related-origin-browser');
      const result = await relatedOriginBrowser(
        rpId,
        'https://app.test',
        () => request('/.well-known/webauthn'),
        async () => {
          const changed = await request(`/clients/${id}`, 'PUT', { webauthn_related_origins: [] });
          expect(changed.status).toBe(200);
        }
      );
      expect(result.signatures).toEqual([true, true]);
      expect(result.discoveryRequests).toBeGreaterThanOrEqual(2);
      expect(result.denial).toBe('SecurityError');
    },
    30_000
  );

  it('defaults off, persists opt-in, and publishes only after RP activation', async () => {
    const created = await create();
    expect(created.status, await created.clone().text()).toBe(201);
    const id = (await clientResponse(created)).client.client_id;
    expect((await request('/.well-known/webauthn')).status).toBe(404);
    expect((await request(`/clients/${id}`)).status).toBe(200);
    let changed = await request(`/clients/${id}`, 'PUT', {
      webauthn_related_origins: ['RP.example.net', 'https://rp.example.net/'],
    });
    expect(changed.status, await changed.clone().text()).toBe(200);
    expect(
      (await clientResponse(await request(`/clients/${id}`))).client.webauthn_related_origins
    ).toEqual(['https://rp.example.net']);
    expect((await request('/.well-known/webauthn')).status).toBe(404);
    changed = await request(`/clients/${id}`, 'PUT', { enabled: true });
    expect(changed.status, await changed.clone().text()).toBe(200);
    let publicResult = await request('/.well-known/webauthn');
    expect(publicResult.headers.get('Content-Type')).toContain('application/json');
    expect(publicResult.headers.get('Cache-Control')).toBe('no-store');
    expect(await publicResult.json()).toEqual({ origins: ['https://rp.example.net'] });
    const metadata = await getClient(env, 'a', id, store.adapter);
    expect(
      relatedWebAuthnRpId(
        env.ISSUER_URL,
        'https://rp.example.net',
        metadata?.webauthn_related_origins
      )
    ).toBe('auth.example.com');
    expect(await isRegisteredClientOrigin(store.adapter, 'a', 'https://rp.example.net', id)).toBe(
      true
    );
    expect(await isRegisteredClientOrigin(store.adapter, 'b', 'https://rp.example.net', id)).toBe(
      false
    );
    expect((await request('/.well-known/webauthn', 'GET', undefined, 'b')).status).toBe(404);
    expect(
      (
        await request(`/clients/${id}`, 'PUT', {
          webauthn_related_origins: ['https://new.example.net'],
        })
      ).status
    ).toBe(200);
    publicResult = await request('/.well-known/webauthn');
    expect(await publicResult.json()).toEqual({ origins: ['https://new.example.net'] });
    expect(await isRegisteredClientOrigin(store.adapter, 'a', 'https://rp.example.net', id)).toBe(
      false
    );
    expect((await request(`/clients/${id}`, 'PUT', { enabled: false })).status).toBe(200);
    expect((await request('/.well-known/webauthn')).status).toBe(404);
    expect((await request(`/clients/${id}`, 'PUT', { webauthn_related_origins: [] })).status).toBe(
      200
    );
    expect(
      (await clientResponse(await request(`/clients/${id}`))).client.webauthn_related_origins
    ).toEqual([]);
  });
  it('combines only enabled RP opt-ins, deduplicates them, and withdraws each independently', async () => {
    const a = await clientResponse(
      await create({ enabled: true, webauthn_related_origins: ['b.test', 'a.test'] })
    );
    const b = await clientResponse(
      await create({ enabled: true, webauthn_related_origins: ['a.test', 'c.test'] })
    );
    await create({ enabled: false, webauthn_related_origins: ['disabled.test'] });
    expect(await (await request('/.well-known/webauthn')).json()).toEqual({
      origins: ['https://a.test', 'https://b.test', 'https://c.test'],
    });
    expect(
      (await request(`/clients/${a.client.client_id}`, 'PUT', { enabled: false })).status
    ).toBe(200);
    expect(await (await request('/.well-known/webauthn')).json()).toEqual({
      origins: ['https://a.test', 'https://c.test'],
    });
    expect(
      (await request(`/clients/${b.client.client_id}`, 'PUT', { webauthn_related_origins: [] }))
        .status
    ).toBe(200);
    expect((await request('/.well-known/webauthn')).status).toBe(404);
  });
  it('does not publish partial trust if stored opt-ins cannot be decoded', async () => {
    const created = await clientResponse(
      await create({ enabled: true, webauthn_related_origins: ['app.test'] })
    );
    await store.adapter.execute(
      'UPDATE oauth_clients SET webauthn_related_origins=? WHERE client_id=? AND tenant_id=?',
      ['{broken', created.client.client_id, 'a']
    );
    const result = await request('/.well-known/webauthn');
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: 'temporarily_unavailable' });
  });
  it('does not write malformed opt-ins or advertise unapproved domains', async () => {
    for (const origins of [
      ['https://*.example.net'],
      ['http://app.example.net'],
      ['https://app.example.net/path'],
    ]) {
      expect((await create({ webauthn_related_origins: origins })).status).toBe(400);
    }
    expect(
      await store.adapter.query('SELECT client_id FROM oauth_clients WHERE tenant_id=?', ['a'])
    ).toHaveLength(0);
    expect((await request('/.well-known/webauthn')).status).toBe(404);
  });
});
