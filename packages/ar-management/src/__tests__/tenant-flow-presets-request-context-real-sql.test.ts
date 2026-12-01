import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AdminAuthContext, DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import { requestContextMiddleware } from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';
import { adminTenantFlowPresetsHandler } from '../tenant-service-flow-presets';
const state = vi.hoisted(() => ({
  db: undefined as DatabaseAdapter | undefined,
  resolve: vi.fn(),
}));
// The registry transport is substituted; request classification, authority and all SQL are real.
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  resolveTenantDatabaseSourceFromRegistry: async (...args: unknown[]) => {
    state.resolve(...args);
    return { source: state.db };
  },
}));
afterEach(() => vi.clearAllMocks());
describe('global tenant preset catalog through the real request context', () => {
  it('resolves source metadata without a tenant header or destination runtime', async () => {
    const { db, adapter } = openCoreStore('source');
    state.db = adapter;
    try {
      const app = new Hono<{ Bindings: Env; Variables: { adminAuth: AdminAuthContext } }>();
      app.use('*', requestContextMiddleware());
      app.use('*', async (c, next) => {
        c.set('adminAuth', {
          userId: 'preset-machine',
          authMethod: 'machine_access_token',
          actorType: 'machine',
          tenantId: 'default',
          tenantScope: ['*'],
          roles: [],
          globalRoles: [],
          permissions: ['admin:tenants:provision'],
          globalPermissions: ['admin:tenants:provision'],
        });
        await next();
      });
      app.get('/api/admin/tenant-flow-presets', adminTenantFlowPresetsHandler);
      const response = await app.request(
        'https://default.example.com/api/admin/tenant-flow-presets',
        {},
        {
          DEFAULT_TENANT_ID: 'default',
          BASE_DOMAIN: 'example.com',
        }
      );
      expect(response.status).toBe(200);
      const payload: unknown = await response.json();
      const expectedFlows: unknown = expect.arrayContaining([
        expect.objectContaining({ kind: 'login', is_default: 1 }),
      ]);
      expect(payload).toMatchObject({
        source_tenant_id: 'default',
        flows: expectedFlows,
      });
      expect(state.resolve).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ tenantId: 'default', role: 'tenant_core' })
      );
    } finally {
      db.close();
    }
  });
});
