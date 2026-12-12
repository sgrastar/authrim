import { DatabaseSync, type SQLInputValue } from './test-sqlite';
import { describe, expect, it, vi } from 'vitest';

const holder = vi.hoisted(() => ({ adapter: null as unknown }));

vi.mock('@authrim/ar-lib-core', () => ({
  createLogger: () => ({ module: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }),
  ensureAdminDatabaseAdapter: () => holder.adapter,
  ensureDatabaseAdapter: vi.fn(),
  getDefaultTenantId: vi.fn(),
  isMultiTenantEnabled: vi.fn(),
  isValidTenantIdentifier: () => true,
  listEnvironmentTenantDefaultStores: vi.fn(),
  storeImmediateChunkedSensitiveDetailJson: vi.fn(),
}));

import { listTokenRefreshRuns } from '../services/token-refresh';

/**
 * A scheduled run is one pass over several tenants. What a tenant is shown of it is its own part;
 * the cursors name other tenants, the totals count them, and the configuration the run recorded is
 * the one every tenant shares.
 */

function database() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE admin_jobs (
      id TEXT PRIMARY KEY NOT NULL,
      tenant_id TEXT NOT NULL DEFAULT 'platform',
      tenant_key TEXT,
      environment_id TEXT,
      job_type TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      current_step TEXT,
      active_job_key TEXT,
      scope_key TEXT,
      control_operation_id TEXT,
      idempotency_key TEXT,
      request_hash TEXT,
      progress TEXT,
      config TEXT,
      cursor_json TEXT,
      steps_json TEXT,
      result TEXT,
      input_object_key TEXT,
      result_object_key TEXT,
      object_catalog_id TEXT,
      error_code TEXT,
      error_message TEXT,
      attempt_count INTEGER NOT NULL DEFAULT 0,
      max_attempts INTEGER NOT NULL DEFAULT 3,
      next_run_at INTEGER,
      estimated_completion INTEGER,
      lease_owner TEXT,
      lease_expires_at INTEGER,
      fencing_token INTEGER NOT NULL DEFAULT 0,
      purge_state TEXT NOT NULL DEFAULT 'none',
      created_by TEXT NOT NULL DEFAULT 'system',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      started_at INTEGER,
      completed_at INTEGER,
      expires_at INTEGER,
      dead_lettered_at INTEGER
    );
    INSERT INTO admin_jobs (
      id, tenant_id, tenant_key, job_type, status, current_step, config, cursor_json,
      result, object_catalog_id, error_message, created_at, updated_at, started_at, completed_at
    ) VALUES
      ('scheduled', 'platform', NULL, 'external_token_refresh_run', 'partial_failure', 'scheduled',
       '{"secret":"shared"}',
       '{"actorType":null,"actorId":null,"cursorBefore":"tenant-a","cursorAfter":"tenant-z"}',
       '{"selectedTenantsCount":3,"processedTenants":3,"failedTenants":1,"tokensRefreshed":12}',
       'detail-1', NULL, 100, 200, 100, 200),
      ('manual-a', 'tenant-a', 'tenant-a', 'external_token_refresh_run', 'completed', 'manual_tenant',
       '{"secret":"shared"}',
       '{"actorType":"admin","actorId":"u1","cursorBefore":null,"cursorAfter":null}',
       '{"selectedTenantsCount":1,"processedTenants":1,"failedTenants":0,"tokensRefreshed":4}',
       'detail-2', NULL, 300, 400, 300, 400),
      ('manual-b', 'tenant-b', 'tenant-b', 'external_token_refresh_run', 'completed', 'manual_tenant',
       '{"secret":"shared"}',
       '{"actorType":"admin","actorId":"u2","cursorBefore":null,"cursorAfter":null}',
       '{"selectedTenantsCount":1,"processedTenants":1,"failedTenants":0,"tokensRefreshed":9}',
       NULL, NULL, 500, 600, 500, 600);
    INSERT INTO admin_jobs (
      id, tenant_id, job_type, status, scope_key, control_operation_id, result, error_message,
      created_at, updated_at, started_at, completed_at
    ) VALUES
      ('scheduled:tenant-a', 'tenant-a', 'external_token_refresh_tenant_run', 'completed',
       'scheduled:tenant-a', 'scheduled', '{"tokensRefreshed":5}', NULL, 100, 150, 100, 150),
      ('scheduled:tenant-b', 'tenant-b', 'external_token_refresh_tenant_run', 'failed',
       'scheduled:tenant-b', 'scheduled', '{"tokensRefreshed":7}', 'boom', 100, 160, 100, 160);
  `);
  holder.adapter = {
    async query(sql: string, params: unknown[] = []) {
      return db.prepare(sql).all(...(params as SQLInputValue[])) as never;
    },
  };
}

describe('listTokenRefreshRuns', () => {
  it('shows a tenant its own part of a scheduled run and its own manual runs only', async () => {
    database();

    const runs = await listTokenRefreshRuns({} as never, 'tenant-a', 50, 'tenant');

    expect(runs.map((run) => run.id)).toEqual(['manual-a', 'scheduled']);
    const scheduled = runs.find((run) => run.id === 'scheduled');
    expect(scheduled).toMatchObject({
      // The pass as a whole ended in a partial failure; this tenant's part did not.
      status: 'completed',
      selected_tenants_count: 1,
      processed_tenants: 1,
      failed_tenants: 0,
      tokens_refreshed: 5,
      cursor_before: null,
      cursor_after: null,
      detail_object_catalog_id: null,
    });
    expect(JSON.stringify(runs)).not.toContain('tenant-z');
    expect(JSON.stringify(runs)).not.toContain('secret');
  });

  it("counts a failed tenant's own failure and its own error only", async () => {
    database();

    const runs = await listTokenRefreshRuns({} as never, 'tenant-b', 50, 'tenant');

    expect(runs.find((run) => run.id === 'scheduled')).toMatchObject({
      status: 'failed',
      processed_tenants: 0,
      failed_tenants: 1,
      tokens_refreshed: 7,
      error_message: 'boom',
    });
  });

  it('gives the platform the whole run, still without the recorded configuration', async () => {
    database();

    const runs = await listTokenRefreshRuns({} as never, 'tenant-a', 50, 'platform');

    expect(runs.find((run) => run.id === 'scheduled')).toMatchObject({
      selected_tenants_count: 3,
      cursor_after: 'tenant-z',
    });
    expect(JSON.stringify(runs)).not.toContain('secret');
  });
});
