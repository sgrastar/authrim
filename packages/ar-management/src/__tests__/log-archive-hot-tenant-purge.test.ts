import { readRenderedMigrationSql } from '../../../../test/helpers/migration-source.mjs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { DatabaseSync } from './test-sqlite';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  encodeLogIcebergRetentionJobConfig,
  encodeLogIcebergRetentionScopeKey,
  parseLogIcebergRetentionJobConfig,
} from '@authrim/ar-lib-core/services/log-iceberg-retention-scope';
// The test passes ready adapters in place of the D1 bindings.
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  ensureDatabaseAdapter: (adapter: unknown) => adapter,
}));

import { deriveTenantKeyFromTenantId } from '@authrim/ar-lib-logging/contract';
import { registerHotTenantPurge } from '../log-archive-hot-tenant-purge';

const REPO_ROOT = resolve(fileURLToPath(new URL('.', import.meta.url)), '../../../..');
const TABLE = '11111111-2222-3333-4444-555555555555';
const GENERATION = 'generation-0001';
const ACCOUNT = 'a'.repeat(32);
const BUCKET = 'env-log-archive';

function adapterOf(db: InstanceType<typeof DatabaseSync>): DatabaseAdapter {
  const run = (sql: string, params: unknown[] = []) => db.prepare(sql).all(...(params as never[]));
  return {
    getType: () => 'd1',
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
  const admin = new DatabaseSync(':memory:');
  const ddl = readRenderedMigrationSql(
    resolve(REPO_ROOT, 'migrations/admin/d1'),
    '008_consolidate_admin_schema.sql'
  );
  admin.exec(extractSection(ddl, '-- 4.32 Admin jobs', '-- 4.34 Log chunk record index'));
  const core = new DatabaseSync(':memory:');
  core.exec('CREATE TABLE tenants (id TEXT PRIMARY KEY, tenant_key TEXT)');
  core.prepare('INSERT INTO tenants VALUES (?,?)').run('gone', 't_gone_key');
  core.prepare('INSERT INTO tenants VALUES (?,?)').run('kept', 't_kept_key');
  core.prepare('INSERT INTO tenants VALUES (?,?)').run('derived', null);
  const job = (id: string, key: string, dataset: string) =>
    admin
      .prepare(
        `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at)
         VALUES (?,'x',?,'log_iceberg_retention','completed',?,?,'[]','none',1,1)`
      )
      .run(
        id,
        key,
        encodeLogIcebergRetentionScopeKey({
          tableUuid: TABLE,
          storageGeneration: GENERATION,
          tenantKey: key,
          sourceDataset: dataset,
        }),
        encodeLogIcebergRetentionJobConfig({
          table_uuid: TABLE,
          storage_generation: GENERATION,
          source_dataset: dataset,
          cutoff: 0,
          snapshot_id: null,
        })
      );
  job('j1', 't_gone_key', 'audit.events');
  job('j2', 't_gone_key', 'auth.logins');
  job('j3', 't_kept_key', 'audit.events');
  job('j4', 't_gone_key', 'system.snapshot_gc');
  const full = {
    AUTHRIM_LOG_ARCHIVE_MODE: 'pipeline',
    AUTHRIM_LOG_ARCHIVE_STORAGE_GENERATION: GENERATION,
    AUTHRIM_LOG_ARCHIVE_SCHEMA_VERSION: '1',
    AUTHRIM_LOG_ARCHIVE_ACTIVATED_AT: '2026-01-01T00:00:00.000Z',
    AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: ACCOUNT,
    AUTHRIM_LOG_ARCHIVE_BUCKET: BUCKET,
    AUTHRIM_LOG_ARCHIVE_CATALOG_URI: `https://catalog.cloudflarestorage.com/${ACCOUNT}/${BUCKET}`,
    AUTHRIM_LOG_ARCHIVE_WAREHOUSE: `${ACCOUNT}_${BUCKET}`,
    AUTHRIM_LOG_ARCHIVE_NAMESPACE: 'authrim_logs',
    AUTHRIM_LOG_ARCHIVE_TABLE: 'logs_v1_g1',
    AUTHRIM_LOG_ARCHIVE_TABLE_UUID: TABLE,
    AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: 'f'.repeat(64),
    DB_ADMIN: adapterOf(admin),
    DB: adapterOf(core),
    ...env,
  };
  const states = () =>
    (
      admin
        .prepare(
          "SELECT tenant_key,config,purge_state FROM admin_jobs WHERE job_type='log_iceberg_retention' ORDER BY id"
        )
        .all() as Array<{ tenant_key: string; config: string; purge_state: string }>
    ).map((r) => ({
      tenant_key: r.tenant_key,
      source_dataset: parseLogIcebergRetentionJobConfig(r.config)?.source_dataset,
      purge_state: r.purge_state,
    }));
  return { env: full as unknown as Env, states };
}

function hotOnlyOverrides(): Record<string, unknown> {
  return {
    AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
    AUTHRIM_LOG_ARCHIVE_HOT_ONLY: 'enabled',
    AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: undefined,
    AUTHRIM_LOG_ARCHIVE_BUCKET: undefined,
    AUTHRIM_LOG_ARCHIVE_CATALOG_URI: undefined,
    AUTHRIM_LOG_ARCHIVE_WAREHOUSE: undefined,
    AUTHRIM_LOG_ARCHIVE_NAMESPACE: undefined,
    AUTHRIM_LOG_ARCHIVE_TABLE: undefined,
    AUTHRIM_LOG_ARCHIVE_TABLE_UUID: undefined,
    AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: undefined,
  };
}

describe('registerHotTenantPurge', () => {
  it("requests the purge of every scope of the tenant's key, once however often it is asked", async () => {
    const s = setup();
    expect(await registerHotTenantPurge(s.env, 'gone')).toEqual({
      status: 'registered',
      scopes: 2,
    });
    expect(await registerHotTenantPurge(s.env, 'gone')).toEqual({
      status: 'registered',
      scopes: 0,
    });
    expect(s.states()).toEqual([
      { tenant_key: 't_gone_key', source_dataset: 'audit.events', purge_state: 'requested' },
      { tenant_key: 't_gone_key', source_dataset: 'auth.logins', purge_state: 'requested' },
      { tenant_key: 't_kept_key', source_dataset: 'audit.events', purge_state: 'none' },
      { tenant_key: 't_gone_key', source_dataset: 'system.snapshot_gc', purge_state: 'none' },
    ]);
  });

  it('is a no-op for a tenant that never wrote a log', async () => {
    const s = setup();
    expect(await registerHotTenantPurge(s.env, 'derived')).toEqual({
      status: 'registered',
      scopes: 0,
    });
  });

  it('uses the key the writer derives for a row without a stored one', async () => {
    const key = await deriveTenantKeyFromTenantId('derived', 'salt-for-test');
    const s = setup({ LOGGING_TENANT_KEY_SALT: 'salt-for-test' });
    const admin = (s.env.DB_ADMIN as unknown as { execute: DatabaseAdapter['execute'] }).execute;
    await admin(
      `INSERT INTO admin_jobs(id,tenant_id,tenant_key,job_type,status,scope_key,config,steps_json,purge_state,created_at,updated_at)
       VALUES ('jd','x',?,'log_iceberg_retention','completed',?,?,'[]','none',1,1)`,
      [
        key,
        encodeLogIcebergRetentionScopeKey({
          tableUuid: TABLE,
          storageGeneration: GENERATION,
          tenantKey: key,
          sourceDataset: 'audit.events',
        }),
        encodeLogIcebergRetentionJobConfig({
          table_uuid: TABLE,
          storage_generation: GENERATION,
          source_dataset: 'audit.events',
          cutoff: 0,
          snapshot_id: null,
        }),
      ]
    );
    expect(await registerHotTenantPurge(s.env, 'derived')).toEqual({
      status: 'registered',
      scopes: 1,
    });
  });

  it('refuses a tenant without a row instead of guessing its key', async () => {
    await expect(registerHotTenantPurge(setup().env, 'missing')).rejects.toThrow(
      'hot_tenant_purge_tenant_row_missing'
    );
  });

  it('skips only without a hot archive or in local staging; a missing database is an error; hot-only requests a purge', async () => {
    expect(
      await registerHotTenantPurge(setup({ AUTHRIM_LOG_ARCHIVE_MODE: undefined }).env, 'gone')
    ).toEqual({ status: 'skipped', reason: 'hot_not_configured' });
    const local = setup({
      AUTHRIM_LOG_ARCHIVE_MODE: 'scheduled',
      AUTHRIM_LOG_ARCHIVE_LOCAL_STAGING_ONLY: 'true',
      ISSUER_URL: 'http://localhost:8787',
      AUTHRIM_LOG_ARCHIVE_DB_RETENTION_DAYS: '7',
      AUTHRIM_LOG_ARCHIVE_EXPORT_INTERVAL_MINUTES: '5',
      AUTHRIM_LOG_ARCHIVE_ACCOUNT_ID: undefined,
      AUTHRIM_LOG_ARCHIVE_BUCKET: undefined,
      AUTHRIM_LOG_ARCHIVE_CATALOG_URI: undefined,
      AUTHRIM_LOG_ARCHIVE_WAREHOUSE: undefined,
      AUTHRIM_LOG_ARCHIVE_NAMESPACE: undefined,
      AUTHRIM_LOG_ARCHIVE_TABLE: undefined,
      AUTHRIM_LOG_ARCHIVE_TABLE_UUID: undefined,
      AUTHRIM_LOG_ARCHIVE_PHYSICAL_FINGERPRINT: undefined,
    });
    expect(await registerHotTenantPurge(local.env, 'gone')).toEqual({
      status: 'skipped',
      reason: 'hot_local_staging',
    });
    const hotOnly = setup(hotOnlyOverrides());
    // Hot-only has no retention jobs: one purge request row for the tenant, made once.
    expect(await registerHotTenantPurge(hotOnly.env, 'gone')).toEqual({
      status: 'registered',
      scopes: 1,
    });
    expect(await registerHotTenantPurge(hotOnly.env, 'gone')).toEqual({
      status: 'registered',
      scopes: 0,
    });
    expect(hotOnly.states().every((row) => row.purge_state === 'none')).toBe(true);
    const admin = hotOnly.env.DB_ADMIN as unknown as DatabaseAdapter;
    expect(
      await admin.query(
        "SELECT tenant_id,status,purge_state FROM admin_jobs WHERE job_type='log_iceberg_hot_only_purge'"
      )
    ).toEqual([{ tenant_id: 'gone', status: 'pending', purge_state: 'requested' }]);
    // Keyed by tenant ID in the Admin database: no Core lookup, but the Admin database is needed.
    expect(
      await registerHotTenantPurge(
        setup({ ...hotOnlyOverrides(), DB: undefined }).env,
        'never-in-core'
      )
    ).toEqual({ status: 'registered', scopes: 1 });
    await expect(
      registerHotTenantPurge(setup({ ...hotOnlyOverrides(), DB_ADMIN: undefined }).env, 'gone')
    ).rejects.toThrow('hot_tenant_purge_admin_database_missing');
    await expect(registerHotTenantPurge(setup({ DB: undefined }).env, 'gone')).rejects.toThrow(
      'hot_tenant_purge_core_database_missing'
    );
    await expect(
      registerHotTenantPurge(setup({ DB_ADMIN: undefined }).env, 'gone')
    ).rejects.toThrow('hot_tenant_purge_admin_database_missing');
  });
});
