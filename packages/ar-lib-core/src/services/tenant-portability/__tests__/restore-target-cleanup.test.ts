import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../../db/adapter';
import type { TenantBackupStepContext } from '../operation-executor';
import { TenantBackupOperationStore } from '../operation-store';
import { cleanupTenantBackupRestoreTargetPage } from '../restore-target-cleanup';

let sql: DatabaseSync;
let database: Pick<DatabaseAdapter, 'queryOne' | 'execute'>;
let context: TenantBackupStepContext;
let now: number;

beforeEach(async () => {
  sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys=ON');
  for (const stmt of readCurrentStreamSql(
    new URL('../../../../../../migrations/admin/d1/', import.meta.url)
  ))
    sql.exec(stmt);
  database = {
    async queryOne<T>(statement: string, params: unknown[] = []) {
      return (sql.prepare(statement).get(...(params as SQLInputValue[])) as T | undefined) ?? null;
    },
    async execute(statement: string, params: unknown[] = []) {
      return {
        success: true,
        rowsAffected: Number(sql.prepare(statement).run(...(params as SQLInputValue[])).changes),
      };
    },
  };
  const store = new TenantBackupOperationStore(database);
  await store.create({
    id: 'import-a',
    tenantId: 'tenant-a',
    kind: 'import',
    idempotencyKey: 'request-a',
    requestDigest: 'ab'.repeat(32),
    actorId: 'admin-a',
    now: 100,
  });
  sql
    .prepare(
      `INSERT INTO tenant_backup_operation_datasets
        (id,tenant_id,operation_id,entry_kind,secondary_digest_sha256,state,ordinal,digest_sha256,created_at)
       VALUES ('plan_head:import-a','tenant-a','import-a','restore_plan_head',?,'sealed',2,?,101)`
    )
    .run('aa'.repeat(32), '3'.repeat(64));
  for (let ordinal = 0; ordinal < 2; ordinal += 1) {
    const targetId = `target-${ordinal}`;
    const payload = JSON.stringify({
      version: 1,
      kind: 'sqlite-restore-target',
      targetId,
      resourceId: `resource-${ordinal}`,
      provisioningId: `provision-${ordinal}`,
      seedFingerprint: String(ordinal + 1).repeat(64),
    });
    sql
      .prepare(
        `INSERT INTO tenant_backup_operation_datasets
          (id,tenant_id,operation_id,entry_kind,ordinal,dataset_id,payload_json,secondary_digest_sha256,digest_sha256,created_at)
         VALUES (?,'tenant-a','import-a','restore_plan_item',?,?,?,?,?,101)`
      )
      .run(
        `plan_item:import-a:${ordinal}`,
        ordinal,
        `restore-target:${targetId}`,
        payload,
        String(ordinal + 2).repeat(64),
        String(ordinal + 3).repeat(64)
      );
  }
  await store.requestCancel('tenant-a', 'import-a', 102);
  const operation = await store.claimCancellation('tenant-a', 'import-a', 'cleaner', 103);
  now = 104;
  context = {
    operation: operation!,
    lease: {
      tenantId: 'tenant-a',
      operationId: 'import-a',
      owner: 'cleaner',
      fencingToken: operation!.fencing_token,
    },
    signal: new AbortController().signal,
  };
});

afterEach(() => sql.close());

it('records cleanup only after exact physical target deletion and proves an empty retry', async () => {
  const deleted = new Set<string>();
  let lose = true;
  const cleanup = async (target: { targetId: string; planDigest: string }) => {
    expect(target.planDigest).toBe('3'.repeat(64));
    deleted.add(target.targetId);
    if (target.targetId === 'target-1' && lose) {
      lose = false;
      throw new Error('response_lost');
    }
    return { done: true };
  };
  expect(
    await cleanupTenantBackupRestoreTargetPage({ database, context, cleanup, now: () => now })
  ).toEqual({ done: false });
  await expect(
    cleanupTenantBackupRestoreTargetPage({ database, context, cleanup, now: () => now })
  ).rejects.toThrow('response_lost');
  const countReceipts = () =>
    Object.keys(
      JSON.parse(
        (
          sql
            .prepare(
              "SELECT cleanup_receipts_json FROM tenant_backup_operations WHERE id='import-a'"
            )
            .get() as { cleanup_receipts_json: string }
        ).cleanup_receipts_json
      ) as Record<string, unknown>
    ).length;
  expect(countReceipts()).toBe(1);
  expect(
    await cleanupTenantBackupRestoreTargetPage({ database, context, cleanup, now: () => now })
  ).toEqual({ done: false });
  expect(
    await cleanupTenantBackupRestoreTargetPage({ database, context, cleanup, now: () => now })
  ).toEqual({ done: true });
  expect([...deleted].sort()).toEqual(['target-0', 'target-1']);
  expect(sql.prepare('PRAGMA foreign_key_check').all()).toEqual([]);
});

it('records a target only once the adapter reports it done', async () => {
  const pages = new Map<string, number>();
  const cleanup = async (target: { targetId: string }) => {
    const page = (pages.get(target.targetId) ?? 0) + 1;
    pages.set(target.targetId, page);
    return { done: page === 3 };
  };
  const step = () =>
    cleanupTenantBackupRestoreTargetPage({ database, context, cleanup, now: () => now });
  const receipts = () =>
    Object.keys(
      JSON.parse(
        (
          sql
            .prepare(
              "SELECT cleanup_receipts_json FROM tenant_backup_operations WHERE id='import-a'"
            )
            .get() as { cleanup_receipts_json: string }
        ).cleanup_receipts_json
      ) as Record<string, unknown>
    ).length;
  expect(await step()).toEqual({ done: false });
  expect(await step()).toEqual({ done: false });
  expect(receipts()).toBe(0);
  expect(await step()).toEqual({ done: false });
  expect(receipts()).toBe(1);
  for (let i = 0; i < 3; i++) await step();
  expect(receipts()).toBe(2);
  expect(await step()).toEqual({ done: true });
  expect(Object.fromEntries(pages)).toEqual({ 'target-0': 3, 'target-1': 3 });
});

it('rejects a stale cancellation lease without invoking provider cleanup', async () => {
  now = 700_000;
  let called = false;
  await expect(
    cleanupTenantBackupRestoreTargetPage({
      database,
      context,
      cleanup: async () => {
        called = true;
        return { done: true };
      },
      now: () => now,
    })
  ).rejects.toThrow('backup_restore_cleanup_fenced');
  expect(called).toBe(false);
});
