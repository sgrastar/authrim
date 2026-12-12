import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../../db/adapter';
import {
  runTenantBackupOperationCleanupStep,
  type TenantBackupOperationCleanupAdapter,
} from '../operation-cleanup';
import { executeTenantBackupSlice } from '../operation-executor';
import { TenantBackupOperationStore } from '../operation-store';

let sql: DatabaseSync;
let database: Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute'>;
let store: TenantBackupOperationStore;
let now: number;

beforeEach(() => {
  sql = new DatabaseSync(':memory:');
  sql.exec('PRAGMA foreign_keys=ON');
  for (const stmt of readCurrentStreamSql(
    new URL('../../../../../../migrations/admin/d1/', import.meta.url)
  ))
    sql.exec(stmt);
  database = {
    async query<T>(statement: string, params: unknown[] = []) {
      return sql.prepare(statement).all(...(params as SQLInputValue[])) as T[];
    },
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
  store = new TenantBackupOperationStore(database);
  now = 100;
});

afterEach(() => sql.close());

function installedAdapter(): TenantBackupOperationCleanupAdapter {
  return {
    abortBoundary: vi.fn(async () => undefined),
    resolveSnapshotSource: vi.fn(async () => {
      throw new Error('unexpected snapshot');
    }),
    cleanupStagingPage: vi.fn(async () => ({ done: true })),
    cleanupAdditionalPage: vi.fn(async () => ({ done: true })),
    assertClean: vi.fn(async () => undefined),
  };
}

async function createCancelled(kind: 'export' | 'import') {
  const id = `${kind}-operation`;
  await store.create({
    id,
    tenantId: 'tenant-a',
    kind,
    idempotencyKey: `${kind}-request`,
    requestDigest: 'ab'.repeat(32),
    actorId: 'admin-a',
    now,
  });
  await store.requestCancel('tenant-a', id, ++now);
  return id;
}

it('advances an export through verified cleanup stages before marking it cancelled', async () => {
  const operationId = await createCancelled('export');
  const adapter = installedAdapter();
  for (let slices = 0; slices < 7; slices += 1) {
    now += 1;
    await executeTenantBackupSlice(
      store,
      {
        tenantId: 'tenant-a',
        operationId,
        workerId: `worker-${slices}`,
        signal: new AbortController().signal,
      },
      {
        async run() {
          throw new Error('unexpected run');
        },
        cleanup: (context) =>
          runTenantBackupOperationCleanupStep({ database, context, adapter, now: () => now }),
      },
      () => now
    );
  }
  expect((await store.get('tenant-a', operationId))?.state).toBe('cancelled');
  expect(adapter.abortBoundary).toHaveBeenCalledTimes(1);
  expect(adapter.cleanupStagingPage).toHaveBeenCalledTimes(1);
  expect(adapter.cleanupAdditionalPage).toHaveBeenCalledTimes(1);
  expect(adapter.assertClean).toHaveBeenCalledTimes(1);
});

it('prepares import cleanup first and waits for adapter-owned staging', async () => {
  const operationId = await createCancelled('import');
  const adapter = {
    ...installedAdapter(),
    prepareImportCleanup: vi
      .fn()
      .mockResolvedValueOnce({ done: false })
      .mockResolvedValueOnce({ done: true }),
  };
  vi.mocked(adapter.cleanupStagingPage)
    .mockResolvedValueOnce({ done: false })
    .mockResolvedValueOnce({ done: true });
  for (let slices = 0; slices < 6; slices += 1) {
    now += 1;
    await executeTenantBackupSlice(
      store,
      {
        tenantId: 'tenant-a',
        operationId,
        workerId: `worker-${slices}`,
        signal: new AbortController().signal,
      },
      {
        async run() {
          throw new Error('unexpected run');
        },
        cleanup: (context) =>
          runTenantBackupOperationCleanupStep({ database, context, adapter, now: () => now }),
      },
      () => now
    );
  }
  expect((await store.get('tenant-a', operationId))?.state).toBe('cancelled');
  expect(adapter.abortBoundary).not.toHaveBeenCalled();
  expect(adapter.prepareImportCleanup).toHaveBeenCalledTimes(2);
  expect(adapter.cleanupStagingPage).toHaveBeenCalledTimes(2);
});

it('removes an input frame index and its receipt before staging cleanup', async () => {
  const operationId = await createCancelled('import');
  const bundle = 'ab'.repeat(16);
  for (const [sequence, objectOffset, plainOffset] of [
    [0, 133, 0],
    [1, 1158, 1000],
  ])
    sql
      .prepare(
        `INSERT INTO tenant_backup_artifacts
        (id,tenant_id,artifact_kind,operation_id,bundle_id,ordinal,byte_count,secondary_ordinal,metadata_json)
        VALUES (?,?,'input_frame',?,?,?,1025,1000,?)`
      )
      .run(
        `input_frame:${operationId}:${bundle}:${sequence}`,
        'tenant-a',
        operationId,
        bundle,
        sequence,
        JSON.stringify({ object_offset: objectOffset, plain_offset: plainOffset })
      );
  sql.prepare(`UPDATE tenant_backup_operations SET container_inputs_json=? WHERE id=?`).run(
    JSON.stringify({
      [bundle]: {
        object_key: 'k',
        object_version: 'v',
        object_etag: 'e',
        object_size: 2500,
        manifest_sha256: 'cd'.repeat(32),
        dataset_stats: {},
        verified_at: 1,
      },
    }),
    operationId
  );
  const adapter = installedAdapter();
  for (let slices = 0; slices < 6; slices += 1) {
    now += 1;
    await executeTenantBackupSlice(
      store,
      {
        tenantId: 'tenant-a',
        operationId,
        workerId: `worker-${slices}`,
        signal: new AbortController().signal,
      },
      {
        async run() {
          throw new Error('unexpected run');
        },
        cleanup: (context) =>
          runTenantBackupOperationCleanupStep({ database, context, adapter, now: () => now }),
      },
      () => now
    );
  }
  expect((await store.get('tenant-a', operationId))?.state).toBe('cancelled');
  expect(
    sql
      .prepare(
        "SELECT count(*) AS n FROM tenant_backup_artifacts WHERE artifact_kind='input_frame'"
      )
      .get()?.n
  ).toBe(0);
  expect(
    sql
      .prepare('SELECT container_inputs_json FROM tenant_backup_operations WHERE id=?')
      .get(operationId)
  ).toEqual({ container_inputs_json: '{}' });
});

it('fails closed on an unknown cleanup cursor', async () => {
  const operationId = await createCancelled('import');
  sql.prepare("UPDATE tenant_backup_operations SET cursor_json='{}' WHERE id=?").run(operationId);
  now += 1;
  const claimed = await store.claimCancellation('tenant-a', operationId, 'worker', now);
  await expect(
    runTenantBackupOperationCleanupStep({
      database,
      context: {
        operation: claimed!,
        lease: {
          tenantId: 'tenant-a',
          operationId,
          owner: 'worker',
          fencingToken: claimed!.fencing_token,
        },
        signal: new AbortController().signal,
      },
      adapter: installedAdapter(),
      now: () => now,
    })
  ).rejects.toThrow('backup_cleanup_cursor');
});
