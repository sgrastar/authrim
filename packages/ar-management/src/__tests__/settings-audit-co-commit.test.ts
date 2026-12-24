// A settings change committed with its admin audit record in one batch (ADMIN_SETTINGS_AUDIT_CO_COMMIT,
// the AWS admin Env's opt-in): the real getSettingsManager, prepareAdminOperationAudit,
// AdminAuditLogRepository and canonical store over the Admin D1 stream on SQLite, with the hot-only
// scheduled log store. The adapter checks expectedRowsAffected inside its transaction, as the
// PostgreSQL adapter does (and reports `postgres`; the one PostgreSQL clock expression the hot
// store's restore guard uses is rewritten to SQLite's).
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync as SqliteDatabase } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  readSettingsWriteFence,
  type AdminSettingsSaveGuard,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';

const mocks = vi.hoisted(() => ({ recordAdminOperationAudit: vi.fn() }));
vi.mock('../admin-operation-audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../admin-operation-audit')>()),
  recordAdminOperationAudit: mocks.recordAdminOperationAudit,
}));

import {
  getSettingsManager,
  settingsAuditCoCommitEnabled,
} from '../routes/settings-v2/settings-support';
import {
  applyTenantSettingsChange,
  saveTenantSettingsTogether,
} from '../routes/settings-v2/tenant-settings-apply';
import { prepareAdminOperationAudit } from '../admin-operation-audit';

type Json = Record<string, unknown>;

interface Statement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number | bigint };
}
interface Database {
  exec(sql: string): void;
  prepare(sql: string): Statement;
}
const DatabaseSync = SqliteDatabase as unknown as new (path: string) => Database;
const ADMIN_MIGRATIONS = new URL('../../../../migrations/admin/d1/', import.meta.url);
const PG_NOW = 'CAST(EXTRACT(EPOCH FROM clock_timestamp())*1000 AS BIGINT)';
const SQLITE_NOW = "(CAST(strftime('%s','now') AS INTEGER)*1000)";

function database(type = 'postgres') {
  const db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(ADMIN_MIGRATIONS)) db.exec(sql);
  const run = (sql: string) => db.prepare(sql.replaceAll(PG_NOW, SQLITE_NOW));
  const bind = (params: unknown[] = []) => params.map((value) => value ?? null);
  const adapter = {
    query: async (sql: string, params?: unknown[]) => run(sql).all(...bind(params)),
    queryOne: async (sql: string, params?: unknown[]) => run(sql).get(...bind(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => ({
      rowsAffected: Number(run(sql).run(...bind(params)).changes),
      success: true,
    }),
    batch: async (
      statements: Array<{ sql: string; params?: unknown[]; expectedRowsAffected?: number }>
    ) => {
      db.exec('BEGIN');
      try {
        const results = statements.map(({ sql, params, expectedRowsAffected }) => {
          const rowsAffected = Number(run(sql).run(...bind(params)).changes);
          if (expectedRowsAffected !== undefined && rowsAffected !== expectedRowsAffected)
            throw new Error('database_batch_rows_affected_mismatch');
          return { rowsAffected, success: true };
        });
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn(adapter),
    isHealthy: async () => ({ healthy: true, latencyMs: 1, type }),
    getType: () => type,
    close: async () => undefined,
  };
  return { db, adapter: adapter as unknown as DatabaseAdapter };
}

const ROOT = 'ab'.repeat(32);
const LOG_STORE = {
  AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
  AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
  AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: 'aws-hot-generation-0001',
  AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
  AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: '2026-01-01T00:00:00.000Z',
  OBJECT_ENCRYPTION_ROOT_KEY: ROOT,
  OBJECT_ENCRYPTION_KEY_VERSION: '1',
  LOG_ARCHIVE_CONTENT_HMAC_KEY: 'cd'.repeat(32),
  LOG_ARCHIVE_ROOT_KEYRING: JSON.stringify({
    schema_version: 1,
    current_version: 1,
    roots: { 1: ROOT },
  }),
};
const BANNER = 'environment-banner';
const PLATFORM = { type: 'platform' } as const;
const ADMIN = {
  userId: 'admin-1',
  email: 'admin@example.test',
  authMethod: 'session',
  sessionId: 'session-1',
  actorType: 'human',
  roles: ['ar_super_admin'],
  permissions: [],
};

let db: Database;
let adapter: DatabaseAdapter;
let env: Record<string, unknown>;

/** The platform tenant's Core row the tenant key is read from. */
const core = {
  queryOne: async (sql: string, params: unknown[]) =>
    sql.includes('FROM tenants') && params[0] === 'default' ? { tenant_key: 'tk-default' } : null,
  query: async () => [],
  execute: async () => ({ rowsAffected: 0, success: true }),
  batch: async () => [],
  transaction: async () => undefined,
  isHealthy: async () => ({ healthy: true, latencyMs: 1, type: 'postgres' }),
  getType: () => 'postgres',
  close: async () => undefined,
};

function kv() {
  const values = new Map<string, string>();
  return {
    get: async (key: string) => values.get(key) ?? null,
    put: async (key: string, value: string) => void values.set(key, value),
    delete: async (key: string) => void values.delete(key),
  };
}

async function seedBanner(): Promise<string> {
  const data = { 'environment_banner.enabled': false };
  const saved = await new DatabaseSettingsCanonicalStore(adapter).create(BANNER, PLATFORM, {
    data,
    version: generateVersion(data),
  });
  return saved.version;
}

/** One PATCH through a real Hono context (actor, tenant, request headers), as the route runs it. */
async function patch(
  ifMatch: string,
  options: { context?: boolean; adminAuth?: unknown } = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const app = new Hono<{ Bindings: Env }>();
  app.patch('/banner', async (c) => {
    (c as unknown as { set(k: string, v: unknown): void }).set('tenantId', 'default');
    (c as unknown as { set(k: string, v: unknown): void }).set(
      'adminAuth',
      options.adminAuth === undefined ? ADMIN : options.adminAuth
    );
    try {
      const manager = getSettingsManager(
        c.env,
        options.context === false ? undefined : (c as never),
        true
      );
      const result = await manager.patch(
        BANNER,
        PLATFORM,
        { ifMatch, set: { 'environment_banner.enabled': true } },
        'admin-1'
      );
      return c.json(result as unknown as Record<string, unknown>);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'unknown' }, 500);
    }
  });
  const response = await app.request(
    '/banner',
    { method: 'PATCH', headers: { 'X-Forwarded-For': '198.51.100.7', 'User-Agent': 'test' } },
    env
  );
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

const count = (sql: string) => (db.prepare(sql).get() as { n: number }).n;
const records = () =>
  count("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='record'");
const eventReceipts = () =>
  count("SELECT COUNT(*) AS n FROM log_iceberg_records WHERE record_kind='event_receipt'");
const receipts = () =>
  count("SELECT COUNT(*) AS n FROM admin_audit_log WHERE event_kind='receipt'");
const bannerVersion = () =>
  (
    db
      .prepare(
        "SELECT version_hash FROM settings_documents WHERE scope_kind='platform' AND category_or_key=?"
      )
      .get(BANNER) as { version_hash: string }
  ).version_hash;

beforeEach(() => {
  ({ db, adapter } = database());
  env = {
    DB_ADMIN: adapter,
    DB: core,
    SETTINGS: kv(),
    ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled',
    ...LOG_STORE,
  };
  mocks.recordAdminOperationAudit.mockReset().mockResolvedValue('audit-after-save');
});

describe('the co-commit switch', () => {
  it('is off when unset, on only for exactly "enabled", and refuses any other value', () => {
    expect(settingsAuditCoCommitEnabled({})).toBe(false);
    expect(settingsAuditCoCommitEnabled({ ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled' })).toBe(true);
    for (const value of ['', 'true', 'Enabled', 'on'])
      expect(() => settingsAuditCoCommitEnabled({ ADMIN_SETTINGS_AUDIT_CO_COMMIT: value })).toThrow(
        'settings_audit_co_commit_invalid'
      );
    expect(() =>
      getSettingsManager({ ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'yes' } as unknown as Env)
    ).toThrow('settings_audit_co_commit_invalid');
  });
});

describe('a settings change with its audit record in one batch', () => {
  it('commits the document, one encrypted record and its receipt, and no post-save audit', async () => {
    const before = await seedBanner();
    const response = await patch(before);
    expect(response).toMatchObject({
      status: 200,
      body: { applied: ['environment_banner.enabled'] },
    });
    expect(bannerVersion()).not.toBe(before);
    expect([records(), eventReceipts(), receipts()]).toEqual([1, 1, 1]);
    // The receipt names the record it stands for, and the record its tenant.
    const receipt = db
      .prepare("SELECT id, tenant_id, receipt_hmac FROM admin_audit_log WHERE event_kind='receipt'")
      .get() as { id: string; tenant_id: string; receipt_hmac: string };
    expect(receipt.tenant_id).toBe('default');
    expect(
      db
        .prepare(
          "SELECT tenant_id, tenant_key, source_dataset, event_id FROM log_iceberg_records WHERE record_kind='record' AND payload_hmac=?"
        )
        .get(receipt.receipt_hmac)
    ).toEqual({
      tenant_id: 'default',
      tenant_key: 'tk-default',
      source_dataset: 'admin.admin_audit_log',
      event_id: receipt.id,
    });
    expect(mocks.recordAdminOperationAudit).not.toHaveBeenCalled();
  });

  it('saves nothing when the record would be skipped (a guard no-op fails the batch)', async () => {
    const before = await seedBanner();
    // Stands in for a restore hold or erasure guard that leaves the record unwritten (0 rows).
    db.exec(
      "CREATE TRIGGER skip_record BEFORE INSERT ON log_iceberg_records WHEN NEW.record_kind='record' BEGIN SELECT RAISE(IGNORE); END"
    );
    expect(await patch(before)).toEqual({
      status: 500,
      body: { error: 'database_batch_rows_affected_mismatch' },
    });
    expect(bannerVersion()).toBe(before);
    expect([records(), eventReceipts(), receipts()]).toEqual([0, 0, 0]);
  });

  it('saves nothing when a record statement fails', async () => {
    const before = await seedBanner();
    db.exec(
      "CREATE TRIGGER fail_receipt BEFORE INSERT ON admin_audit_log WHEN NEW.event_kind='receipt' BEGIN SELECT RAISE(ABORT, 'receipt_refused'); END"
    );
    expect((await patch(before)).status).toBe(500);
    expect(bannerVersion()).toBe(before);
    expect([records(), eventReceipts(), receipts()]).toEqual([0, 0, 0]);
  });

  it.each([
    [
      'no log store',
      () => delete env.AUTHRIM_LOG_ARCHIVE_MODE,
      'log_iceberg_configuration_required',
    ],
    [
      'a pipeline log store',
      () => (env.AUTHRIM_LOG_ARCHIVE_MODE = 'pipeline'),
      'log_iceberg_configuration_invalid',
    ],
    [
      'a log archive writer binding',
      () => (env.LOG_ARCHIVE_WRITER = { resolveTenantKey: async () => 'tk' }),
      'admin_audit_prepare_writer_unsupported',
    ],
    [
      'an engine that checks rows after commit',
      () => ((adapter as unknown as { getType: () => string }).getType = () => 'd1'),
      'admin_audit_prepare_engine_unsupported',
    ],
  ])('refuses the change and saves nothing with %s', async (_name, change, error) => {
    const before = await seedBanner();
    change();
    expect(await patch(before)).toEqual({ status: 500, body: { error } });
    expect(bannerVersion()).toBe(before);
    expect([records(), eventReceipts(), receipts()]).toEqual([0, 0, 0]);
    expect(mocks.recordAdminOperationAudit).not.toHaveBeenCalled();
  });

  it('refuses a change without the request context or without an administrator', async () => {
    const before = await seedBanner();
    expect(await patch(before, { context: false })).toEqual({
      status: 500,
      body: { error: 'settings_audit_context_required' },
    });
    expect(await patch(before, { adminAuth: null })).toEqual({
      status: 500,
      body: { error: 'admin_audit_actor_required' },
    });
    expect(bannerVersion()).toBe(before);
    expect([records(), eventReceipts(), receipts()]).toEqual([0, 0, 0]);
  });

  it('commits several categories with one record each, or none of them', async () => {
    const tenant = { type: 'tenant', id: 'default' } as const;
    const app = new Hono<{ Bindings: Env }>();
    app.post('/together', async (c) => {
      const context = c as unknown as { set(key: string, value: unknown): void };
      context.set('tenantId', 'default');
      context.set('adminAuth', ADMIN);
      const manager = getSettingsManager(c.env, c as never, true);
      const { stale } = await c.req.json<{ stale: boolean }>();
      const session = await manager.getAll('session', tenant);
      const oauth = await manager.getAll('oauth', tenant);
      try {
        await manager.patchMany(
          tenant,
          [
            {
              category: 'session',
              request: { ifMatch: session.version, set: { 'session.default_ttl': 43_200_000 } },
            },
            {
              category: 'oauth',
              request: {
                ifMatch: stale ? generateVersion({ stale }) : oauth.version,
                set: { 'oauth.sso_enabled': false },
              },
            },
          ],
          'admin-1'
        );
        return c.json({ saved: true });
      } catch (error) {
        return c.json({ error: error instanceof Error ? error.name : 'unknown' }, 409);
      }
    });
    const together = (stale: boolean) =>
      app.request('/together', { method: 'POST', body: JSON.stringify({ stale }) }, env);
    const documents = () =>
      count("SELECT COUNT(*) AS n FROM settings_documents WHERE scope_kind='tenant'");

    expect((await together(true)).status).toBe(409);
    expect([documents(), records(), eventReceipts(), receipts()]).toEqual([0, 0, 0, 0]);
    expect((await together(false)).status).toBe(200);
    expect([documents(), records(), eventReceipts(), receipts()]).toEqual([2, 2, 2, 2]);
    expect(mocks.recordAdminOperationAudit).not.toHaveBeenCalled();
  });
});

describe("a save that would stop a tenant's sign-in", () => {
  const changes = (versions: Record<'session' | 'oauth', string>) => [
    {
      category: 'session' as const,
      body: { ifMatch: versions.session, set: { 'session.default_ttl': 43_200_000 }, clear: [] },
    },
    {
      category: 'oauth' as const,
      body: { ifMatch: versions.oauth, set: { 'oauth.sso_enabled': false }, clear: [] },
    },
  ];
  /** Runs `run` with the context, administrator and stored versions a route has. */
  async function inRoute(
    run: (
      c: Parameters<typeof saveTenantSettingsTogether>[0]['c'],
      versions: Record<'session' | 'oauth', string>
    ) => Promise<Response | null>
  ) {
    const tenant = { type: 'tenant', id: 'default' } as const;
    const app = new Hono<{ Bindings: Env }>();
    app.post('/run', async (c) => {
      const context = c as unknown as { set(key: string, value: unknown): void };
      context.set('tenantId', 'default');
      context.set('adminAuth', ADMIN);
      const manager = getSettingsManager(c.env, c as never, true);
      const versions = {
        session: (await manager.getAll('session', tenant)).version,
        oauth: (await manager.getAll('oauth', tenant)).version,
      };
      return (await run(c as never, versions)) ?? c.body(null, 204);
    });
    return app.request('/run', { method: 'POST' }, env);
  }
  const refusal = {
    error: 'invalid_request',
    error_description: 'aws_admin_settings_would_stop_sign_in',
    reason: 'aws_refresh_token_lifetime_unsupported',
  };
  const documents = () =>
    count("SELECT COUNT(*) AS n FROM settings_documents WHERE scope_kind='tenant'");

  it('is judged with every document saved together, and saves none of them', async () => {
    let answer: { refusal: string } | null = { refusal: refusal.reason };
    const asked: unknown[] = [];
    const guard: AdminSettingsSaveGuard = async (candidates) => {
      for (const { category, scope, document } of candidates)
        asked.push({ category, scope, document: await document() });
      return answer;
    };
    env.ADMIN_SETTINGS_SAVE_GUARD = guard;
    const together = () =>
      inRoute((c, versions) =>
        saveTenantSettingsTogether({
          c,
          adminAuth: ADMIN as never,
          tenantId: 'default',
          changes: changes(versions),
        })
      );
    const refused = await together();
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual(refusal);
    const scope = { type: 'tenant', id: 'default' };
    expect(asked).toEqual([
      { category: 'session', scope, document: { 'session.default_ttl': 43_200_000 } },
      { category: 'oauth', scope, document: { 'oauth.sso_enabled': false } },
    ]);
    expect(documents()).toBe(0);
    // The refusal is recorded for each category, as a version conflict is.
    expect(
      mocks.recordAdminOperationAudit.mock.calls.map((call) => (call[1] as Json).metadata)
    ).toEqual(
      ['session', 'oauth'].map((category): unknown =>
        expect.objectContaining({
          category,
          result: 'failure',
          reason: 'aws_admin_settings_would_stop_sign_in',
          code: refusal.reason,
        })
      )
    );

    answer = null;
    expect((await together()).status).toBe(204);
    expect(documents()).toBe(2);
  });

  it('is refused on a dry run too, which tells the caller and records nothing', async () => {
    const guard = vi.fn(async () => ({ refusal: refusal.reason }));
    env.ADMIN_SETTINGS_SAVE_GUARD = guard;
    const onRefusal = vi.fn();
    const refused = await inRoute((c, versions) =>
      applyTenantSettingsChange({
        c,
        adminAuth: { ...ADMIN, tenantId: 'default' } as never,
        tenantId: 'default',
        category: 'oauth',
        dryRun: true,
        readBody: async () => changes(versions)[1].body,
        onRefusal,
      })
    );
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual(refusal);
    expect(onRefusal).toHaveBeenCalledWith({
      kind: 'state',
      code: 'aws_admin_settings_would_stop_sign_in',
    });
    expect(guard).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ dryRun: true })
    );
    expect(documents()).toBe(0);
    expect(mocks.recordAdminOperationAudit).not.toHaveBeenCalled();
  });

  it.each(['one', 'both'] as const)(
    'commits %s with the fence of the judgement, or answers a conflict and saves nothing',
    async (kind) => {
      const key = { scopeId: '__platform__', name: 'sign_in_settings' };
      let overtaken = true;
      env.ADMIN_SETTINGS_SAVE_GUARD = async () => {
        const fence = await readSettingsWriteFence(adapter, key);
        // Another judged save commits before this one does.
        if (overtaken)
          await adapter.batch([...(await readSettingsWriteFence(adapter, key)).statements]);
        return { commitWith: fence };
      };
      let ifMatch = '';
      const run = () =>
        inRoute((c, versions) => {
          ifMatch = versions.oauth;
          return kind === 'both'
            ? saveTenantSettingsTogether({
                c,
                adminAuth: ADMIN as never,
                tenantId: 'default',
                changes: changes(versions),
              })
            : applyTenantSettingsChange({
                c,
                adminAuth: { ...ADMIN, tenantId: 'default' } as never,
                tenantId: 'default',
                category: 'oauth',
                readBody: async () => changes(versions)[1].body,
              });
        });
      const epoch = () =>
        count(
          "SELECT epoch_or_version AS n FROM admin_coordination_state WHERE state_key='settings_fence:sign_in_settings'"
        );
      const lost = await run();
      expect(lost.status).toBe(409);
      expect(await lost.json()).toMatchObject({
        error: 'conflict',
        message: 'Other settings were updated at the same moment. Please try again.',
        ...(kind === 'one' ? { currentVersion: ifMatch } : {}),
      });
      expect([documents(), records(), receipts(), epoch()]).toEqual([0, 0, 0, 1]);
      // Recorded as any version conflict is.
      const categories = kind === 'one' ? ['oauth'] : ['session', 'oauth'];
      expect(
        mocks.recordAdminOperationAudit.mock.calls.map((call) => (call[1] as Json).metadata)
      ).toMatchObject(
        categories.map((category) => ({ category, result: 'failure', reason: 'version_conflict' }))
      );

      overtaken = false;
      expect((await run()).ok).toBe(true);
      expect([documents(), records(), epoch()]).toEqual([categories.length, categories.length, 2]);
    }
  );
});

describe('without the switch (Cloudflare)', () => {
  it('saves first and writes the audit after the save, as before', async () => {
    delete env.ADMIN_SETTINGS_AUDIT_CO_COMMIT;
    const before = await seedBanner();
    expect((await patch(before)).status).toBe(200);
    expect(bannerVersion()).not.toBe(before);
    expect([records(), eventReceipts(), receipts()]).toEqual([0, 0, 0]);
    expect(mocks.recordAdminOperationAudit).toHaveBeenCalledTimes(1);
    expect(mocks.recordAdminOperationAudit.mock.calls[0]?.[1]).toMatchObject({
      action: 'settings.settings.updated',
      resourceType: 'settings',
      resourceId: `platform:platform:${BANNER}`,
    });
  });
});

describe('prepareAdminOperationAudit', () => {
  function context(adminAuth: unknown = ADMIN, tenantId: unknown = 'default') {
    const values: Record<string, unknown> = { adminAuth, tenantId };
    return {
      env,
      get: (key: string) => values[key],
      req: { header: (name: string) => (name === 'User-Agent' ? 'test' : undefined) },
    } as never;
  }
  const input = { action: 'settings.settings.updated', resourceType: 'settings', resourceId: 'x' };

  it('answers the receipt and the record statements, each required to write one row', async () => {
    const prepared = await prepareAdminOperationAudit(context(), input);
    expect(prepared.statements).toHaveLength(3);
    expect(prepared.statements.every((statement) => statement.expectedRowsAffected === 1)).toBe(
      true
    );
    expect(prepared.statements[0]?.sql).toMatch(/^INSERT INTO admin_audit_log/u);
    await expect(prepared.confirm()).rejects.toThrow('admin_audit_receipt_conflict');
    await adapter.batch([...prepared.statements]);
    await expect(prepared.confirm()).resolves.toBeUndefined();
    expect([records(), eventReceipts(), receipts()]).toEqual([1, 1, 1]);
  });

  it('fails closed without a tenant or an administrator, whatever the action', async () => {
    await expect(prepareAdminOperationAudit(context(ADMIN, ''), input)).rejects.toThrow(
      'admin_audit_tenant_required'
    );
    await expect(prepareAdminOperationAudit(context(null), input)).rejects.toThrow(
      'admin_audit_actor_required'
    );
  });
});
