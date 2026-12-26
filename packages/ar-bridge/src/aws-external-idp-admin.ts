import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import { Hono } from 'hono';
import {
  handleAdminCreateProvider,
  handleAdminDeleteProvider,
  handleAdminGetProvider,
  handleAdminListProviders,
  handleAdminRegisterProvider,
  handleAdminUpdateProvider,
} from './admin/providers';

const PROVIDERS = '/api/admin/external-providers';

type Variables = { tenantId: string; adminAuth: AdminAuthContext };

/**
 * The provider administration of `./index`'s admin entrypoint, run in the Admin API's own process.
 * The Admin API has authenticated the administrator, so that is handed over instead of being read
 * from the request again. Upstream token refresh is not here: this runtime does not run its job.
 */
function adminApp(tenantId: string, adminAuth: AdminAuthContext) {
  const app = new Hono<{ Bindings: Env; Variables: Variables }>();
  app.use('*', async (c, next) => {
    c.set('tenantId', tenantId);
    c.set('adminAuth', adminAuth);
    await next();
  });
  app.get(PROVIDERS, (c) => handleAdminListProviders(c as never));
  app.post(PROVIDERS, (c) => handleAdminCreateProvider(c as never));
  app.get(`${PROVIDERS}/:id`, (c) => handleAdminGetProvider(c as never));
  app.put(`${PROVIDERS}/:id`, (c) => handleAdminUpdateProvider(c as never));
  app.delete(`${PROVIDERS}/:id`, (c) => handleAdminDeleteProvider(c as never));
  app.post(`${PROVIDERS}/:id/register`, (c) => handleAdminRegisterProvider(c as never));
  app.notFound((c) => c.json({ error: 'not_found' }, 404));
  return app;
}

export async function fetchAwsExternalIdpAdmin(
  request: Request,
  input: { env: Env; tenantId: string; adminAuth: AdminAuthContext }
): Promise<Response> {
  return adminApp(input.tenantId, input.adminAuth).fetch(request, input.env);
}
