import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { adminApiSurfaceHandler } from '../admin-api-surface';
import { findAdminRouteAccessRule } from '../admin-route-access';

const app = new Hono<{ Bindings: Env }>();
app.get('/api/admin/me/api-surface', adminApiSurfaceHandler);

async function read(env: Partial<Env>): Promise<unknown> {
  const response = await app.request('/api/admin/me/api-surface', {}, env);
  expect(response.status).toBe(200);
  return response.json();
}

describe('GET /api/admin/me/api-surface', () => {
  it('says the whole API is served when no ingress names a list', async () => {
    expect(await read({})).toEqual({ surface: 'full' });
  });

  it('echoes the list an ingress names', async () => {
    const listed = {
      exact: ['GET /api/admin/tenants'],
      patterns: [{ methods: ['GET'], path: '^/api/admin/tenants/[a-z]+$' }],
    };
    expect(await read({ ADMIN_API_SURFACE: listed })).toEqual({ surface: 'listed', ...listed });
  });

  it('is open to any signed-in administrator', () => {
    expect(findAdminRouteAccessRule('GET', '/api/admin/me/api-surface')?.authenticated).toBe(true);
  });
});
