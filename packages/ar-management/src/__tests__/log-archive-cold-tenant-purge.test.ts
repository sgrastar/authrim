import { readRenderedMigrationSql } from '../../../../test/helpers/migration-source.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from './test-sqlite';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import { parseColdSweepJobConfig } from '@authrim/ar-lib-core/services/log-archive-cold-sweeps';
// The test passes ready adapters in place of the D1 bindings.
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  ensureDatabaseAdapter: (adapter: unknown) => adapter,
}));

import { registerColdTenantPurge } from '../log-archive-cold-tenant-purge';

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../..');
const COLD = '11111111-2222-3333-4444-555555555555';
const ACCOUNT = 'a'.repeat(32);
const BUCKET = 'env-log-archive-cold';

function adapterOf(db: InstanceType<typeof DatabaseSync>): DatabaseAdapter {
  const run = (sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[]));
  return {
    query: async (sql: string, params?: unknown[]) => run(sql, params),
    queryOne: async (sql: string, params?: unknown[]) => run(sql, params)[0] ?? null,
    execute: async (sql: string, params?: unknown[]) => {
      const result = db.prepare(sql).run(...((params ?? []) as never[]));
      return { rowsAffected: Number(result.changes), success: true };
    },
  } as unknown as DatabaseAdapter;
}

function extractSection(sql: string, startMarker: string, endMarker: string): string {
  const start = sql.indexOf(startMarker);
  const end = sql.indexOf(endMarker, start);
  if (start < 0 || end < 0) throw new Error(`Missing DDL section: ${startMarker}`);
  return sql.slice(start, end);
}

function setup(env: Record<string, unknown> = {}) {
  const { coreRows, ...rest } = env as { coreRows?: [string, string | null][] };
  const admin = new DatabaseSync(':memory:');
  const ddl = readRenderedMigrationSql(
    resolve(REPO_ROOT, 'migrations/admin/d1'),
    '008_consolidate_admin_schema.sql'
  );
  admin.exec(extractSection(ddl, '-- 4.32 Admin jobs', '-- 4.34 Log chunk record index'));
  const core = new DatabaseSync(':memory:');
  core.exec('CREATE TABLE tenants (id TEXT PRIMARY KEY, tenant_key TEXT)');
  core.prepare('INSERT INTO tenants VALUES (?,?)').run('gone', 't_gone_key');
  for (const [id, key] of coreRows ?? [])
    core.prepare('INSERT INTO tenants VALUES (?,?)').run(id, key);
  const full = {
    AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID: ACCOUNT,
    AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: BUCKET,
    AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI: `https://catalog.cloudflarestorage.com/${ACCOUNT}/${BUCKET}`,
    AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE: `${ACCOUNT}_${BUCKET}`,
    AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE: 'authrim_logs',
    AUTHRIM_LOG_ARCHIVE_COLD_TABLE: 'cold_v1_g1',
    AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID: COLD,
    AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT: 'f'.repeat(64),
    LOG_ARCHIVE_COLD: {},
    LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: 'x',
    DB_ADMIN: adapterOf(admin),
    DB: adapterOf(core),
    ...rest,
  };
  const rows = () =>
    (
      admin
        .prepare(
          "SELECT tenant_key,status,config FROM admin_jobs WHERE job_type='log_archive_cold_sweep'"
        )
        .all() as Array<{ tenant_key: string; status: string; config: string }>
    ).map((r) => {
      const cfg = parseColdSweepJobConfig(r.config)!;
      return {
        kind: cfg.kind,
        tenant_key: r.tenant_key,
        source_dataset: cfg.source_dataset,
        state: r.status,
      };
    });
  return { env: full as unknown as Env, rows };
}

describe('registerColdTenantPurge', () => {
  it('registers one purge with the tenant key of the tenant row, once however often it is asked', async () => {
    const s = setup();
    expect(await registerColdTenantPurge(s.env, 'gone')).toEqual({ status: 'registered' });
    expect(await registerColdTenantPurge(s.env, 'gone')).toEqual({ status: 'registered' });
    expect(s.rows()).toEqual([
      { kind: 'erasure', tenant_key: 't_gone_key', source_dataset: '*tenant*', state: 'pending' },
    ]);
  });

  it('registers whatever the transfer flag says', async () => {
    const s = setup({ AUTHRIM_LOG_ARCHIVE_COLD_TRANSFER: 'off' });
    expect(await registerColdTenantPurge(s.env, 'gone')).toEqual({ status: 'registered' });
    expect(s.rows()).toHaveLength(1);
  });

  it('refuses a tenant without a row instead of guessing its key', async () => {
    const s = setup();
    await expect(registerColdTenantPurge(s.env, 'missing-row')).rejects.toThrow(
      'cold_tenant_purge_tenant_row_missing'
    );
    expect(s.rows()).toEqual([]);
  });

  it('derives the key the writer would use for a row without a stored one', async () => {
    const s = setup({ coreRows: [['derived', null]] });
    await registerColdTenantPurge(s.env, 'derived');
    const [row] = s.rows() as Array<{ tenant_key: string }>;
    expect(row.tenant_key).toMatch(/^t_[A-Za-z0-9_-]{1,64}$/u);
  });

  it('skips only without a cold archive; a missing database is an error', async () => {
    const none = setup({
      AUTHRIM_LOG_ARCHIVE_COLD_ACCOUNT_ID: undefined,
      AUTHRIM_LOG_ARCHIVE_COLD_BUCKET: undefined,
      AUTHRIM_LOG_ARCHIVE_COLD_CATALOG_URI: undefined,
      AUTHRIM_LOG_ARCHIVE_COLD_WAREHOUSE: undefined,
      AUTHRIM_LOG_ARCHIVE_COLD_NAMESPACE: undefined,
      AUTHRIM_LOG_ARCHIVE_COLD_TABLE: undefined,
      AUTHRIM_LOG_ARCHIVE_COLD_TABLE_UUID: undefined,
      AUTHRIM_LOG_ARCHIVE_COLD_PHYSICAL_FINGERPRINT: undefined,
      LOG_ARCHIVE_COLD: undefined,
      LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN: undefined,
    });
    expect(await registerColdTenantPurge(none.env, 'gone')).toEqual({
      status: 'skipped',
      reason: 'cold_not_configured',
    });
    expect(none.rows()).toEqual([]);
    // With a cold archive, a missing database is an error (the job retries), not a skip.
    await expect(registerColdTenantPurge(setup({ DB: undefined }).env, 'gone')).rejects.toThrow(
      'cold_tenant_purge_core_database_missing'
    );
    await expect(
      registerColdTenantPurge(setup({ DB_ADMIN: undefined }).env, 'gone')
    ).rejects.toThrow('cold_tenant_purge_admin_database_missing');
  });
});
