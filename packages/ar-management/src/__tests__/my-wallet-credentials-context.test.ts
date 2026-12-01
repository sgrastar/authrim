import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { resolve } from 'node:path';
import { readRenderedMigrationSql } from '../../../../test/helpers/migration-source.mjs';
import type { AdminAuthContext, DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  GLOBAL_SUPER_ADMIN,
  TENANT,
  openAdminDatabase,
  signIn,
  sqliteAdapter,
} from './helpers/admin-authority-fixture';
import { openCoreDatabase, insertTenant } from './helpers/core-database';

const state = vi.hoisted(() => ({
  auth: {} as AdminAuthContext,
  core: null as DatabaseAdapter | null,
  resolveMetadata: vi.fn(),
  createOffer: vi.fn(),
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    adminAuthMiddleware:
      () => async (c: { set(key: string, value: unknown): void }, next: () => Promise<void>) => {
        c.set('adminAuth', state.auth);
        await next();
      },
    resolveTenantMetadataContext: state.resolveMetadata,
    getRateLimitProfileAsync: vi.fn(async () => ({})),
    rateLimitMiddleware: () => async (_c: unknown, next: () => Promise<void>) => next(),
  };
});
vi.mock('../admin-shared', () => ({ writeAdminAuditLog: vi.fn(async () => undefined) }));
vi.mock('../request-issuer', () => ({
  getCanonicalTenantBaseUrlAsync: vi.fn(async () => 'https://home.example.test'),
}));
import { myWalletCredentialsRouter } from '../routes/admin-management/my-wallet-credentials';

const databases: ReturnType<typeof openCoreDatabase>[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
  vi.clearAllMocks();
});

function fixture(derived = false) {
  const admin = openAdminDatabase();
  const core = openCoreDatabase();
  admin.exec(
    readRenderedMigrationSql(
      resolve(__dirname, '../../../../migrations/admin/d1'),
      '004_admin_second_factors.sql'
    )
  );
  insertTenant(core, TENANT);
  databases.push(admin, core);
  const login = signIn(admin, GLOBAL_SUPER_ADMIN);
  const sessionId = login.cookie.split('=')[1];
  if (derived)
    admin
      .prepare('UPDATE admin_sessions SET derived_target_tenant_id = ? WHERE id = ?')
      .run('selected-tenant', sessionId);
  state.auth = {
    userId: login.userId,
    sessionId,
    sessionTenantId: TENANT,
    tenantId: TENANT,
    authMethod: 'session',
    mfaVerified: true,
    authenticationTimeMs: Date.now(),
    roles: [],
    permissions: [],
  };
  state.core = sqliteAdapter(core);
  state.resolveMetadata.mockImplementation(async (_env: unknown, tenantId: string) => {
    if (tenantId !== TENANT) throw new Error('Wrong home tenant');
    return { tenantId, coreDb: state.core };
  });
  state.createOffer.mockResolvedValue({
    offerId: 'offer-1',
    credentialOffer: 'openid-credential-offer://test',
    transactionCode: '123456',
    expiresAt: Date.now() + 60_000,
  });
  const app = new Hono<{ Bindings: Env }>();
  // Own-admin requests deliberately have no tenant metadata context from the global middleware.
  app.use('*', async (c, next) => {
    c.set('tenantId' as never, 'selected-tenant' as never);
    await next();
  });
  app.route('/api/admin/me/wallet-credentials', myWalletCredentialsRouter);
  const env = {
    DB_ADMIN: sqliteAdapter(admin),
    VC_ISSUER: { createAdminCredentialOffer: state.createOffer },
  } as unknown as Env;
  const call = (method: string, suffix = '', key = 'wallet-offer-key') =>
    app.request(
      '/api/admin/me/wallet-credentials' + suffix,
      {
        method,
        headers: { 'Idempotency-Key': key, 'X-Tenant-Id': 'selected-tenant' },
      },
      env
    );
  return { core, call };
}

describe('wallet credentials on platform routes with real SQL and idempotency', () => {
  it('lists the home tenant credentials without a request metadata context', async () => {
    const f = fixture();
    const response = await f.call('GET');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ items: [] });
    expect(state.resolveMetadata).toHaveBeenCalledWith(expect.anything(), TENANT);
  });

  it('resolves the verified home before reserving and replaying an offer', async () => {
    const f = fixture();
    const first = await f.call('POST', '/offers');
    expect(first.status).toBe(201);
    const second = await f.call('POST', '/offers');
    expect(second.status).toBe(201);
    expect(state.createOffer).toHaveBeenCalledOnce();
    expect(state.createOffer).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT }));
    expect(f.core.prepare('SELECT tenant_id FROM idempotency_keys').all()).toEqual([
      { tenant_id: TENANT },
    ]);
  });

  it('rejects a derived session before resolving storage or issuing an offer', async () => {
    const f = fixture(true);
    const response = await f.call('POST', '/offers');
    expect(response.status).toBe(403);
    expect(state.resolveMetadata).not.toHaveBeenCalled();
    expect(state.createOffer).not.toHaveBeenCalled();
    expect(f.core.prepare('SELECT COUNT(*) AS n FROM idempotency_keys').get()).toEqual({ n: 0 });
  });
});
