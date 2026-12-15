import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  CanonicalIdentityRepository,
  CanonicalRuntimeUserWriter,
  persistCustomClaimWrite,
  validateCustomClaimWrite,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';
import { openGuestStore } from './helpers/guest-erasure-fixture';

const sources = vi.hoisted(() => ({
  core: null as DatabaseAdapter | null,
  pii: null as DatabaseAdapter | null,
  schema: null as DatabaseAdapter | null,
  audit: vi.fn(),
  piiAudit: vi.fn(),
}));
vi.mock('../account-lifecycle-audit', async () =>
  (await import('./helpers/test-lifecycle-audit')).lifecycleAuditModuleMock()
);
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  getTenantIdFromContext: (c: { get(key: string): { tenantId: string } }) =>
    c.get('adminAuth').tenantId,
  resolveCustomClaimRuntimeSourcesFromEnv: async () => ({
    nonPiiDb: sources.core,
    piiDb: sources.pii,
    schemaDb: sources.schema,
  }),
  invalidateUserCache: vi.fn(async () => {}),
  publishEvent: vi.fn(async () => {}),
}));
vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: sources.audit }));
vi.mock('../admin-pii-access-log', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../admin-pii-access-log')>()),
  scheduleAdminPiiAccessLog: sources.piiAudit,
}));

import { adminUserProfileHandler, adminUserUpdateHandler } from '../admin-users';
import { registerDeclaredAdminRouteAccessMiddleware } from '../admin-route-access';

describe('schema-based end user profile over real canonical and custom SQL storage', () => {
  let core: ReturnType<typeof openCoreStore>;
  let metadata: ReturnType<typeof openCoreStore>;
  let pii: ReturnType<typeof openGuestStore>;
  let app: Hono<{ Bindings: Env }>;
  let permissions: string[];

  function schema(
    key: string,
    type = 'string',
    personal = false,
    required = false,
    cardinality = 'single',
    rules: unknown = null
  ) {
    metadata.db
      .prepare(
        `INSERT INTO custom_claim_schemas (
      id, tenant_id, field_key, display_label, field_type, cardinality, is_pii, is_required,
      is_active, operation_status, validation_rules, created_at, updated_at
    ) VALUES (?, 'tenant-a', ?, ?, ?, ?, ?, ?, 1, 'active', ?, 1, 1)`
      )
      .run(
        `schema-${key}`,
        key,
        key,
        type,
        cardinality,
        Number(personal),
        Number(required),
        rules ? JSON.stringify(rules) : null
      );
  }
  async function request(method: string, path: string, body?: unknown) {
    return app.request(
      `https://admin.example.test/api/admin/users/${path}`,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      },
      {
        SESSION_REVOCATION_STORE: {
          idFromName: (name: string) => name,
          get: () => ({
            getAccountStateRpc: async () => ({ lifecycle: 'active' }),
            setAccountLifecycleRpc: async () => ({ lifecycle: 'active' }),
            adoptCoreLifecycleRpc: async (...args: unknown[]) => ({
              // Follows Core at once (a denial revoked through Core's version).
              state: { lifecycle: args[3], revokedAfterMs: args[3] === 'active' ? null : args[4] },
              endedSessions: [],
              changed: false,
            }),
          }),
        },
      }
    );
  }
  async function profile() {
    const response = await request('GET', 'user-a/profile');
    expect(response.status).toBe(200);
    return response.json<{
      fields: Array<{ field_key: string; value: unknown; read_only: boolean }>;
    }>();
  }

  beforeEach(async () => {
    vi.clearAllMocks();
    core = openCoreStore();
    metadata = openCoreStore();
    pii = openGuestStore('pii');
    sources.core = core.adapter;
    sources.pii = pii.adapter;
    sources.schema = metadata.adapter;
    permissions = ['admin:users:read', 'admin:users:write'];
    await new CanonicalRuntimeUserWriter(
      new CanonicalIdentityRepository(core.adapter, 'tenant-a'),
      pii.adapter
    ).createFromRuntimeUser({
      tenantId: 'tenant-a',
      userId: 'user-a',
      active: true,
      userType: 'end_user',
      emailVerified: true,
      piiFields: { email: true, name: true },
      sensitiveValues: { email: 'old@example.test', name: 'Original' },
    });
    schema('email', 'string', true);
    schema('email_verified', 'boolean');
    schema('display_name', 'string', true, true);
    schema('employee_code', 'string', false, true, 'single', { max_length: 8 });
    schema('salary', 'number', true, false, 'single', { min: 0, max: 100 });
    schema('tags', 'string', false, false, 'multi');
    schema('enabled', 'boolean');
    schema('locale', 'string', true);
    const validation = await validateCustomClaimWrite({
      db: core.adapter,
      dbPii: pii.adapter,
      schemaDb: metadata.adapter,
      tenantId: 'tenant-a',
      userId: 'user-a',
      requireCompleteRecord: true,
      submitted: {
        display_name: 'Original',
        employee_code: 'E1',
        salary: 0,
        tags: ['a,b', 'c'],
        enabled: false,
      },
    });
    expect(validation.ok).toBe(true);
    if (!validation.ok) throw new Error(validation.error);
    await persistCustomClaimWrite({
      db: core.adapter,
      dbPii: pii.adapter,
      schemaDb: metadata.adapter,
      tenantId: 'tenant-a',
      userId: 'user-a',
      validation,
    });
    app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      (c as unknown as { set(key: string, value: unknown): void }).set('adminAuth', {
        tenantId: 'tenant-a',
        actorId: 'operator-a',
        userId: 'operator-a',
        roles: ['custom_support'],
        permissions,
      });
      await next();
    });
    registerDeclaredAdminRouteAccessMiddleware(app);
    app.get('/api/admin/users/:id/profile', adminUserProfileHandler);
    app.put('/api/admin/users/:id', adminUserUpdateHandler);
  });
  afterEach(() => {
    core.db.close();
    metadata.db.close();
    pii.db.close();
  });

  it('reads canonical aliases, personal and non-personal values, including false and zero', async () => {
    const result = await profile();
    expect(Object.fromEntries(result.fields.map((f) => [f.field_key, f.value]))).toEqual({
      email: 'old@example.test',
      email_verified: true,
      display_name: 'Original',
      employee_code: 'E1',
      salary: 0,
      tags: ['a,b', 'c'],
      enabled: false,
      locale: null,
    });
    expect(result.fields.find((f) => f.field_key === 'email_verified')?.read_only).toBe(true);
    expect(sources.piiAudit).toHaveBeenCalledOnce();
    expect((await request('GET', 'other-user/profile')).status).toBe(404);
  });

  it('persists canonical and schema-managed profile values consistently and reloads typed custom data', async () => {
    const response = await request('PUT', 'user-a', {
      display_name: 'Updated',
      employee_code: 'E2',
      salary: 42,
      tags: ['a,b', 'next'],
      enabled: true,
      locale: 'en',
    });
    expect(response.status).toBe(200);
    const result = await profile();
    expect(Object.fromEntries(result.fields.map((f) => [f.field_key, f.value]))).toMatchObject({
      display_name: 'Updated',
      employee_code: 'E2',
      salary: 42,
      tags: ['a,b', 'next'],
      enabled: true,
      locale: 'en',
    });
    expect(
      pii.db
        .prepare(
          `SELECT display_name AS name_value FROM account_pii_records
      WHERE tenant_id = 'tenant-a' AND user_id = 'user-a'`
        )
        .get()
    ).toEqual({ name_value: 'Updated' });
    const accountCustomFields = JSON.parse(
      (
        core.db
          .prepare(`SELECT custom_fields_json FROM identity_accounts WHERE user_id = 'user-a'`)
          .get() as { custom_fields_json: string }
      ).custom_fields_json
    ) as Record<string, unknown>;
    expect(accountCustomFields.display_name).toBeUndefined();
    expect(
      pii.db
        .prepare(
          `SELECT json_extract(custom_attributes_json, '$.display_name') AS attr_value
             FROM account_pii_records
            WHERE tenant_id = 'tenant-a' AND user_id = 'user-a'`
        )
        .get()
    ).toEqual({ attr_value: 'Updated' });
    expect(sources.audit).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ action: 'user.updated' })
    );
    const clear = await request('PUT', 'user-a', { salary: null, tags: [] });
    expect(clear.status).toBe(200);
    const cleared = Object.fromEntries((await profile()).fields.map((f) => [f.field_key, f.value]));
    expect(cleared.salary).toBeNull();
    expect(cleared.tags).toEqual([]);
  });

  it('rejects invalid or missing required values without changing stored data', async () => {
    expect((await request('PUT', 'user-a', {})).status).toBe(400);
    expect((await request('PUT', 'user-a', { display_name: null })).status).toBe(400);
    expect((await request('PUT', 'user-a', { salary: -1 })).status).toBe(400);
    expect((await request('PUT', 'user-a', { employee_code: ['E2'] })).status).toBe(400);
    expect((await request('PUT', 'user-a', { tags: [{ nested: 'value' }] })).status).toBe(400);
    expect((await request('PUT', 'user-a', { employee_code: null })).status).toBe(400);
    const result = Object.fromEntries((await profile()).fields.map((f) => [f.field_key, f.value]));
    expect(result.salary).toBe(0);
    expect(result.employee_code).toBe('E1');
  });

  it('requires both user read and edit permissions without granting settings access', async () => {
    permissions = ['admin:users:read'];
    expect((await request('GET', 'user-a/profile')).status).toBe(403);
    expect((await request('PUT', 'user-a', { display_name: 'Unauthorized' })).status).toBe(403);
    permissions = ['admin:users:write'];
    expect((await request('GET', 'user-a/profile')).status).toBe(403);
    expect(sources.piiAudit).not.toHaveBeenCalled();
    permissions = ['admin:users:read', 'admin:users:write'];
    expect((await request('GET', 'user-a/profile')).status).toBe(200);
  });
});
