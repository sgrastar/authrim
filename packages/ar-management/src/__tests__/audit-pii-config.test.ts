/**
 * Audit PII Configuration API Tests
 *
 * Tests for the audit PII configuration endpoints:
 * - GET/PUT/DELETE /api/admin/tenants/:tenantId/audit/pii-config
 * - POST /api/admin/tenants/:tenantId/audit/pii-config/preset/gdpr
 * - POST /api/admin/tenants/:tenantId/audit/pii-config/preset/minimal
 * - GET /api/admin/audit/pii-configs
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Hono } from 'hono';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue } from './test-sqlite';
import type { Env } from '@authrim/ar-lib-core';

function createConsolidatedAdminD1(): D1Database {
  const database = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(
    new URL('../../../../migrations/admin/d1/', import.meta.url)
  )) {
    database.exec(sql);
  }
  const prepare = (sql: string) => {
    const statement = database.prepare(sql);
    const makeBound = (values: SQLInputValue[]) => ({
      first: async <T>() => (statement.get(...values) as T | undefined) ?? null,
      all: async <T>() => ({
        success: true,
        results: statement.all(...values) as T[],
        meta: {},
      }),
      runSync: <T>() => {
        const result = statement.run(...values);
        return {
          success: true,
          results: [] as T[],
          meta: {
            changes: Number(result.changes),
            last_row_id: Number('lastInsertRowid' in result ? result.lastInsertRowid : 0),
          },
        };
      },
      async run<T>() {
        return this.runSync<T>();
      },
    });
    const bind = (...values: unknown[]) => makeBound(values as SQLInputValue[]);
    return { bind, first: () => bind().first(), all: () => bind().all(), run: () => bind().run() };
  };
  const session = { prepare, getBookmark: () => 'bookmark' };
  return {
    ...session,
    withSession: () => session,
    batch: async (statements: Array<{ runSync: () => unknown }>) => {
      database.exec('BEGIN');
      try {
        const results = statements.map((statement) => statement.runSync());
        database.exec('COMMIT');
        return results;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    dump: async () => new ArrayBuffer(0),
    exec: async (sql: string) => {
      database.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
}
import { DEFAULT_PII_CONFIG } from '@authrim/ar-lib-core';
import {
  getTenantPIIConfig,
  updateTenantPIIConfig,
  resetTenantPIIConfig,
  applyGDPRPreset,
  applyMinimalPreset,
  listAllTenantPIIConfigs,
} from '../routes/settings/audit-pii-config';

const stepUp = vi.hoisted(() => ({ gate: vi.fn(async (): Promise<Response | null> => null) }));
vi.mock('../admin-step-up-gate', () => ({ requireAdminStepUp: stepUp.gate }));

// Mock KV namespace
function createMockKV(data: Record<string, string> = {}): KVNamespace {
  const store = new Map<string, string>(Object.entries(data));
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    list: vi.fn(async (options?: { prefix?: string }) => {
      const keys = Array.from(store.keys())
        .filter((k) => !options?.prefix || k.startsWith(options.prefix))
        .map((name) => ({ name }));
      return { keys, list_complete: true, cacheStatus: null };
    }),
    getWithMetadata: vi.fn(),
  } as unknown as KVNamespace;
}

async function documentCount(env: Env): Promise<number> {
  const row = await env.DB_ADMIN.prepare(
    "SELECT COUNT(*) AS n FROM settings_documents WHERE doc_kind = 'settings_document' AND scope_kind = 'tenant'"
  ).first<{ n: number }>();
  return row?.n ?? -1;
}

// Create test app
function createTestApp(options: { kv?: KVNamespace } = {}) {
  const mockKV = options.kv ?? createMockKV();

  const app = new Hono<{
    Bindings: Env;
    Variables: { adminUser?: { id: string } };
  }>();

  // Mock admin auth middleware
  app.use('*', async (c, next) => {
    c.set('adminUser', { id: 'test_admin' });
    await next();
  });

  // Mount PII config routes
  app.get('/api/admin/tenants/:tenantId/audit/pii-config', getTenantPIIConfig);
  app.put('/api/admin/tenants/:tenantId/audit/pii-config', updateTenantPIIConfig);
  app.delete('/api/admin/tenants/:tenantId/audit/pii-config', resetTenantPIIConfig);
  app.post('/api/admin/tenants/:tenantId/audit/pii-config/preset/gdpr', applyGDPRPreset);
  app.post('/api/admin/tenants/:tenantId/audit/pii-config/preset/minimal', applyMinimalPreset);
  app.get('/api/admin/audit/pii-configs', listAllTenantPIIConfigs);

  const mockSettings = createMockKV();
  const mockEnv = {
    AUTHRIM_CONFIG: mockKV,
    SETTINGS: mockSettings,
    DB_ADMIN: createConsolidatedAdminD1(),
  } as unknown as Env;

  /** What runtime reads: the tenant's `audit-pii` document as projected to the settings KV. */
  const projected = async (tenantId: string) => {
    const text = await mockSettings.get(`settings:tenant:${tenantId}:audit-pii`);
    return text
      ? ((JSON.parse(text) as Record<string, unknown>)['audit-pii.config'] as
          | Record<string, unknown>
          | undefined)
      : undefined;
  };

  return { app, mockEnv, mockKV, mockSettings, projected };
}

describe('Audit PII Configuration API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    stepUp.gate.mockReset();
    stepUp.gate.mockResolvedValue(null);
  });

  describe('admin step-up (audit.retention.shorten)', () => {
    const refusal = () =>
      new Response(JSON.stringify({ error: 'step_up_required' }), { status: 403 });
    const stored = {
      ...DEFAULT_PII_CONFIG,
      eventLogRetentionDays: 365,
      piiLogRetentionDays: 2555,
      operationalLogRetentionDays: 365,
    };
    const appWithStored = () =>
      createTestApp({
        kv: createMockKV({ 'pii_config:tenant_1': JSON.stringify(stored) }),
      });
    const url = '/api/admin/tenants/tenant_1/audit/pii-config';

    it('shortening a retention on PUT is refused without step-up and nothing is written', async () => {
      stepUp.gate.mockResolvedValueOnce(refusal());
      const { app, mockEnv, projected } = appWithStored();
      const res = await app.request(
        url,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ operationalLogRetentionDays: 1 }),
        },
        mockEnv
      );
      expect(res.status).toBe(403);
      // Refused on first use after an upgrade: nothing is written, not even the adopted document.
      expect(await projected('tenant_1')).toBeUndefined();
      expect(await documentCount(mockEnv)).toBe(0);
      expect(stepUp.gate).toHaveBeenCalledWith(expect.anything(), {
        operation: 'audit.retention.shorten',
        targetTenantId: 'tenant_1',
        params: {
          kind: 'pii_config.update',
          retention_days: {
            eventLogRetentionDays: 365,
            piiLogRetentionDays: 2555,
            operationalLogRetentionDays: 1,
          },
        },
      });
    });

    it('lengthening or leaving retention as is stays ungated', async () => {
      const { app, mockEnv } = appWithStored();
      const res = await app.request(
        url,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ eventLogDetailLevel: 'minimal' }),
        },
        mockEnv
      );
      expect(res.status).toBe(200);
      expect(stepUp.gate).not.toHaveBeenCalled();
    });

    it('reset and presets that shorten retention are gated and write nothing when refused', async () => {
      for (const [method, path, kind] of [
        ['DELETE', url, 'pii_config.reset'],
        ['POST', `${url}/preset/gdpr`, 'pii_config.preset.gdpr'],
        ['POST', `${url}/preset/minimal`, 'pii_config.preset.minimal'],
      ] as const) {
        stepUp.gate.mockReset();
        stepUp.gate.mockResolvedValue(refusal());
        const { app, mockEnv, projected } = appWithStored();
        const res = await app.request(path, { method }, mockEnv);
        expect(res.status).toBe(403);
        expect(await projected('tenant_1')).toBeUndefined();
        expect(await documentCount(mockEnv)).toBe(0);
        expect(stepUp.gate).toHaveBeenCalledWith(
          expect.anything(),
          expect.objectContaining({
            operation: 'audit.retention.shorten',
            params: expect.objectContaining({ kind }) as unknown,
          })
        );
      }
    });

    it('validation failures never reach the gate', async () => {
      const { app, mockEnv } = appWithStored();
      const res = await app.request(
        url,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ eventLogRetentionDays: 0 }),
        },
        mockEnv
      );
      expect(res.status).toBe(400);
      expect(stepUp.gate).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // GET PII Config
  // ==========================================================================

  describe('GET /api/admin/tenants/:tenantId/audit/pii-config', () => {
    it('should return default config when no config exists', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        { method: 'GET' },
        mockEnv
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.tenant_id).toBe('tenant-1');
      expect(body.source).toBe('default');
      expect(body.config).toEqual(DEFAULT_PII_CONFIG);
      expect(body.defaults).toEqual(DEFAULT_PII_CONFIG);
    });

    it('should return stored config when exists', async () => {
      const customConfig = {
        ...DEFAULT_PII_CONFIG,
        piiFields: {
          ...DEFAULT_PII_CONFIG.piiFields,
          ipAddress: true,
        },
        eventLogRetentionDays: 180,
      };

      const mockKV = createMockKV({
        'pii_config:tenant-1': JSON.stringify(customConfig),
      });
      const { app, mockEnv } = createTestApp({ kv: mockKV });

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        { method: 'GET' },
        mockEnv
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.source).toBe('kv');
      expect(body.config.piiFields.ipAddress).toBe(true);
      expect(body.config.eventLogRetentionDays).toBe(180);
    });

    it('should include field descriptions and constraints', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        { method: 'GET' },
        mockEnv
      );

      const body = (await res.json()) as any;

      expect(body.field_descriptions).toHaveProperty('piiFields');
      expect(body.field_descriptions.piiFields).toHaveProperty('email');
      expect(body.retention_constraints).toHaveProperty('event_log');
      expect(body.retention_constraints).toHaveProperty('pii_log');
    });
  });

  // ==========================================================================
  // UPDATE PII Config
  // ==========================================================================

  describe('PUT /api/admin/tenants/:tenantId/audit/pii-config', () => {
    it('should update piiFields', async () => {
      const mockKV = createMockKV();
      const { app, mockEnv, projected } = createTestApp({ kv: mockKV });

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            piiFields: {
              ipAddress: true,
              userAgent: true,
            },
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.success).toBe(true);
      expect(body.config.piiFields.ipAddress).toBe(true);
      expect(body.config.piiFields.userAgent).toBe(true);
      expect((await projected('tenant-1'))?.piiFields).toMatchObject({
        ipAddress: true,
        userAgent: true,
      });
    });

    it('should update eventLogDetailLevel', async () => {
      const mockKV = createMockKV();
      const { app, mockEnv } = createTestApp({ kv: mockKV });

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            eventLogDetailLevel: 'detailed',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.config.eventLogDetailLevel).toBe('detailed');
    });

    it('should update retention days', async () => {
      const mockKV = createMockKV();
      const { app, mockEnv } = createTestApp({ kv: mockKV });

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            eventLogRetentionDays: 180,
            piiLogRetentionDays: 730,
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.config.eventLogRetentionDays).toBe(180);
      expect(body.config.piiLogRetentionDays).toBe(730);
    });

    it('should reject invalid piiFields', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            piiFields: {
              invalidField: true,
            },
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;

      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toContain('Invalid piiFields');
    });

    it('should reject non-boolean piiFields values', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            piiFields: {
              email: 'yes',
            },
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;

      expect(body.error_description).toContain('must be a boolean');
    });

    it('should reject invalid eventLogDetailLevel', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            eventLogDetailLevel: 'verbose',
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;

      expect(body.error_description).toContain('Invalid eventLogDetailLevel');
    });

    it('should reject retention days below minimum', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            eventLogRetentionDays: 0,
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;

      expect(body.error_description).toContain('at least');
    });

    it('rejects retention that is not a whole number of days', async () => {
      const { app, mockEnv } = createTestApp();
      for (const body of [{ eventLogRetentionDays: 90.5 }, { piiLogRetentionDays: '365' }]) {
        const res = await app.request(
          '/api/admin/tenants/tenant-1/audit/pii-config',
          {
            method: 'PUT',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          },
          mockEnv
        );
        expect(res.status).toBe(400);
        expect(((await res.json()) as any).error_description).toContain('whole number of days');
      }
    });

    it('should reject retention days above maximum', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            eventLogRetentionDays: 10000,
          }),
        },
        mockEnv
      );

      expect(res.status).toBe(400);
      const body = (await res.json()) as any;

      expect(body.error_description).toContain('cannot exceed');
    });

    it('should return 503 when the settings store is not configured', async () => {
      const app = new Hono<{ Bindings: Env }>();
      app.put('/api/admin/tenants/:tenantId/audit/pii-config', updateTenantPIIConfig);

      const mockEnv = {} as unknown as Env;

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ eventLogDetailLevel: 'minimal' }),
        },
        mockEnv
      );

      expect(res.status).toBe(503);
    });
  });

  // ==========================================================================
  // RESET PII Config
  // ==========================================================================

  describe('DELETE /api/admin/tenants/:tenantId/audit/pii-config', () => {
    it('should reset config to defaults', async () => {
      const mockKV = createMockKV({
        'pii_config:tenant-1': JSON.stringify({
          ...DEFAULT_PII_CONFIG,
          eventLogRetentionDays: 180,
        }),
      });
      const { app, mockEnv, projected } = createTestApp({ kv: mockKV });

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config',
        { method: 'DELETE' },
        mockEnv
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.success).toBe(true);
      expect(body.reset_to_defaults).toEqual(DEFAULT_PII_CONFIG);
      expect(await projected('tenant-1')).toBeUndefined();
    });
  });

  // ==========================================================================
  // GDPR Preset
  // ==========================================================================

  describe('POST /api/admin/tenants/:tenantId/audit/pii-config/preset/gdpr', () => {
    it('should apply GDPR-compliant preset', async () => {
      const mockKV = createMockKV();
      const { app, mockEnv } = createTestApp({ kv: mockKV });

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config/preset/gdpr',
        { method: 'POST' },
        mockEnv
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.success).toBe(true);
      expect(body.preset).toBe('gdpr');

      // GDPR preset should enable ipAddress as PII
      expect(body.config.piiFields.ipAddress).toBe(true);
      expect(body.config.piiFields.email).toBe(true);
      expect(body.config.piiFields.name).toBe(true);
    });
  });

  // ==========================================================================
  // Minimal Preset
  // ==========================================================================

  describe('POST /api/admin/tenants/:tenantId/audit/pii-config/preset/minimal', () => {
    it('should apply minimal preset', async () => {
      const mockKV = createMockKV();
      const { app, mockEnv } = createTestApp({ kv: mockKV });

      const res = await app.request(
        '/api/admin/tenants/tenant-1/audit/pii-config/preset/minimal',
        { method: 'POST' },
        mockEnv
      );

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.success).toBe(true);
      expect(body.preset).toBe('minimal');
      // Note: 'minimal' preset means minimal PII, not minimal detail level
      // It actually allows 'detailed' logging since less data is considered PII
      expect(body.config.eventLogDetailLevel).toBe('detailed');
    });
  });

  describe('saving against the version that was judged', () => {
    const url = '/api/admin/tenants/tenant_1/audit/pii-config';
    const put = (app: ReturnType<typeof createTestApp>['app'], env: Env, body: unknown) =>
      app.request(
        url,
        {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        },
        env
      );

    it('refuses a write when the configuration changed while the step-up was decided', async () => {
      const f = createTestApp({
        kv: createMockKV({
          'pii_config:tenant_1': JSON.stringify({
            ...DEFAULT_PII_CONFIG,
            eventLogRetentionDays: 365,
          }),
        }),
      });
      // While this request is in its step-up, another one lengthens the retention.
      stepUp.gate.mockImplementationOnce(async () => {
        expect((await put(f.app, f.mockEnv, { piiLogRetentionDays: 2000 })).status).toBe(200);
        return null;
      });
      const res = await put(f.app, f.mockEnv, { eventLogRetentionDays: 30 });
      expect(res.status).toBe(409);
      const config = await f.projected('tenant_1');
      expect(config?.eventLogRetentionDays).toBe(365);
      expect(config?.piiLogRetentionDays).toBe(2000);
    });

    it('adopts the configuration kept before the settings document, once', async () => {
      const f = createTestApp({
        kv: createMockKV({
          'pii_config:tenant_1': JSON.stringify({
            ...DEFAULT_PII_CONFIG,
            eventLogRetentionDays: 200,
          }),
        }),
      });
      expect((await put(f.app, f.mockEnv, { eventLogDetailLevel: 'minimal' })).status).toBe(200);
      // The legacy value is no longer the source: changing it does not change the document.
      await f.mockKV.put(
        'pii_config:tenant_1',
        JSON.stringify({ ...DEFAULT_PII_CONFIG, eventLogRetentionDays: 1 })
      );
      const res = await f.app.request(url, { method: 'GET' }, f.mockEnv);
      const body = await res.json<{ config: { eventLogRetentionDays: number } }>();
      expect(body.config.eventLogRetentionDays).toBe(200);
    });

    it('keeps the legacy key equal to the saved configuration, and removes it on reset', async () => {
      const f = createTestApp({
        kv: createMockKV({
          'pii_config:tenant_1': JSON.stringify({
            ...DEFAULT_PII_CONFIG,
            eventLogRetentionDays: 200,
          }),
        }),
      });
      expect((await put(f.app, f.mockEnv, { eventLogRetentionDays: 300 })).status).toBe(200);
      // Runtime falls back to this key while the projection is missing: it must not lag behind.
      const legacy = JSON.parse((await f.mockKV.get('pii_config:tenant_1')) ?? '{}') as {
        eventLogRetentionDays?: number;
      };
      expect(legacy.eventLogRetentionDays).toBe(300);

      expect((await f.app.request(url, { method: 'DELETE' }, f.mockEnv)).status).toBe(200);
      expect(await f.mockKV.get('pii_config:tenant_1')).toBeNull();
    });

    it('does not create a legacy key for a tenant that never had one', async () => {
      const f = createTestApp({ kv: createMockKV() });
      expect((await put(f.app, f.mockEnv, { eventLogRetentionDays: 300 })).status).toBe(200);
      expect(await f.mockKV.get('pii_config:tenant_1')).toBeNull();
    });

    it('lists adopted and not yet adopted configurations', async () => {
      const f = createTestApp({
        kv: createMockKV({
          'pii_config:tenant_1': JSON.stringify({
            ...DEFAULT_PII_CONFIG,
            eventLogRetentionDays: 200,
          }),
          'pii_config:tenant_2': JSON.stringify({
            ...DEFAULT_PII_CONFIG,
            eventLogRetentionDays: 150,
          }),
        }),
      });
      await put(f.app, f.mockEnv, { eventLogRetentionDays: 300 });
      const res = await f.app.request('/api/admin/audit/pii-configs', { method: 'GET' }, f.mockEnv);
      const body = await res.json<{
        tenants: Array<{ tenant_id: string; config: { eventLogRetentionDays: number } }>;
      }>();
      const days = Object.fromEntries(
        body.tenants.map((t) => [t.tenant_id, t.config.eventLogRetentionDays])
      );
      expect(days).toEqual({ tenant_1: 300, tenant_2: 150 });
    });
  });

  // ==========================================================================
  // List All Configs
  // ==========================================================================

  describe('GET /api/admin/audit/pii-configs', () => {
    it('should list all tenant PII configs', async () => {
      const mockKV = createMockKV({
        'pii_config:tenant-1': JSON.stringify({ ...DEFAULT_PII_CONFIG, eventLogRetentionDays: 90 }),
        'pii_config:tenant-2': JSON.stringify({
          ...DEFAULT_PII_CONFIG,
          eventLogRetentionDays: 180,
        }),
        other_key: 'value', // Should not be included
      });
      const { app, mockEnv } = createTestApp({ kv: mockKV });

      const res = await app.request('/api/admin/audit/pii-configs', { method: 'GET' }, mockEnv);

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.count).toBe(2);
      expect(body.tenants).toHaveLength(2);

      const tenant1Config = body.tenants.find(
        (c: { tenant_id: string }) => c.tenant_id === 'tenant-1'
      );
      expect(tenant1Config).toBeDefined();
      expect(tenant1Config.config.eventLogRetentionDays).toBe(90);
    });

    it('should return empty list when no configs exist', async () => {
      const { app, mockEnv } = createTestApp();

      const res = await app.request('/api/admin/audit/pii-configs', { method: 'GET' }, mockEnv);

      expect(res.status).toBe(200);
      const body = (await res.json()) as any;

      expect(body.tenants).toEqual([]);
      expect(body.count).toBe(0);
    });
  });
});
