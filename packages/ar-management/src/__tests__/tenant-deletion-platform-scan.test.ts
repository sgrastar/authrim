import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { openCoreDatabase } from './helpers/core-database';
import { d1OverSqlite } from './helpers/d1-over-sqlite';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLiteDatabase } from './test-sqlite';
import { processPendingTenantDeletionJobs } from '../tenant-deletion-jobs';

/**
 * Where the scheduled run looks for deletion jobs: DB_ADMIN, whatever tenant the request came
 * through, and nowhere else. The jobs here have an unreadable config, so each claimed one fails at
 * once: which ones were claimed is what is under test. Both databases have the real schema.
 */
const CURSOR_KEY = 'jobs:tenant-deletion:tenant-cursor';
const logger = { info: vi.fn(), error: vi.fn() };

describe('where tenant deletion jobs are found', () => {
  let core: SQLiteDatabase;
  let admin: SQLiteDatabase;
  const kv = { get: vi.fn(async () => 't-prev'), put: vi.fn(), delete: vi.fn() };

  beforeEach(() => {
    vi.clearAllMocks();
    core = openCoreDatabase();
    admin = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(
      new URL('../../../../migrations/admin/d1/', import.meta.url)
    )) {
      admin.exec(sql);
    }
  });

  function environment(overrides: Record<string, unknown> = {}): Env {
    return {
      DB: d1OverSqlite(core),
      DB_ADMIN: d1OverSqlite(admin),
      AUTHRIM_CONFIG: kv,
      ...overrides,
    } as unknown as Env;
  }

  function addJob(
    id: string,
    requestedBy: string,
    options: { updatedAt?: number; jobType?: string; status?: string; nextRunAt?: number } = {}
  ): void {
    admin
      .prepare(
        `INSERT INTO admin_jobs (id, tenant_id, job_type, status, config, next_run_at, created_at,
           updated_at)
         VALUES (?, ?, ?, ?, 'not-json', ?, 1, ?)`
      )
      .run(
        id,
        requestedBy,
        options.jobType ?? 'tenants/delete',
        options.status ?? 'pending',
        options.nextRunAt ?? null,
        options.updatedAt ?? 1
      );
  }
  const claimed = () =>
    (
      admin
        .prepare('SELECT id FROM admin_jobs WHERE started_at IS NOT NULL ORDER BY id')
        .all() as Array<{ id: string }>
    ).map((row) => row.id);

  it('finds the jobs in DB_ADMIN whatever tenant requested them', async () => {
    addJob('job-1', 'default');
    addJob('job-2', 'operator-tenant');
    // A tenant that is in no directory at all.
    addJob('job-3', 'unknown-tenant');

    await processPendingTenantDeletionJobs(environment(), logger);

    expect(claimed()).toEqual(['job-1', 'job-2', 'job-3']);
    expect(admin.prepare('SELECT DISTINCT status, error_message FROM admin_jobs').all()).toEqual([
      { status: 'failed', error_message: 'tenant_deletion_job_config_invalid' },
    ]);
  });

  it('claims only deletion jobs that are pending and due', async () => {
    addJob('due', 'default', { nextRunAt: 1 });
    addJob('later', 'default', { nextRunAt: 9_999_999_999 });
    addJob('running', 'default', {
      status: 'processing',
      updatedAt: Math.floor(Date.now() / 1000),
    });
    addJob('ended', 'default', { status: 'completed' });
    addJob('export', 'default', { jobType: 'tenant-database/export' });

    await processPendingTenantDeletionJobs(environment(), logger);

    expect(claimed()).toEqual(['due']);
  });

  it('claims at most five jobs per run, the longest waiting first', async () => {
    for (let i = 1; i <= 7; i += 1) addJob(`job-${i}`, `tenant-${i}`, { updatedAt: 100 - i });

    await processPendingTenantDeletionJobs(environment(), logger);
    expect(claimed()).toEqual(['job-3', 'job-4', 'job-5', 'job-6', 'job-7']);

    await processPendingTenantDeletionJobs(environment(), logger);
    expect(claimed()).toHaveLength(7);
  });

  it.each([
    ['DB_ADMIN', 'tenant_deletion_admin_database_unavailable'],
    ['DB', 'tenant_deletion_tenant_directory_unavailable'],
  ])('throws and claims nothing without %s', async (binding, error) => {
    addJob('job-1', 'default');

    await expect(
      processPendingTenantDeletionJobs(environment({ [binding]: undefined }), logger)
    ).rejects.toThrow(error);

    expect(claimed()).toEqual([]);
    expect(admin.prepare('SELECT status FROM admin_jobs').get()).toEqual({ status: 'pending' });
  });

  it('never reads or writes the tenant cursor the former scan kept', async () => {
    addJob('job-1', 'default');

    await processPendingTenantDeletionJobs(environment(), logger);

    expect(claimed()).toEqual(['job-1']);
    for (const method of [kv.get, kv.put, kv.delete]) {
      expect(method).not.toHaveBeenCalledWith(CURSOR_KEY);
      expect(method).not.toHaveBeenCalledWith(CURSOR_KEY, expect.anything());
    }
    // It does not need the configuration store at all.
    addJob('job-2', 'default');
    await processPendingTenantDeletionJobs(environment({ AUTHRIM_CONFIG: undefined }), logger);
    expect(claimed()).toEqual(['job-1', 'job-2']);
  });
});
