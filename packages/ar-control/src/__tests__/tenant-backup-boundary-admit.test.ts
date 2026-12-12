import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { afterEach, beforeEach, expect, it } from 'vitest';
import type { ControlEnv } from '../types';
import {
  controlTenantBackupBoundary,
  TENANT_BACKUP_BOUNDARY_DRAIN_MIN_REMAINING_MS,
  TENANT_BACKUP_BOUNDARY_DRAIN_RETRY_MS,
  tenantBackupBoundaryDrainMinRemainingMs,
} from '../tenant-backup-boundary';
import { controlTenantMutationPermit } from '../tenant-backup-mutation-permits';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
let sql: DatabaseSync;
let database: ControlEnv['CONTROL_DB'];

beforeEach(() => {
  sql = new DatabaseSync(':memory:', { enableForeignKeyConstraints: true });
  for (const ddl of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/control/d1')))
    sql.exec(ddl);
  sql.exec('PRAGMA foreign_keys = ON');
  sql.exec(
    "INSERT INTO control_environments(environment_id,environment_name,issuer,created_at,updated_at) VALUES ('env-a','a','urn:authrim:control:env-a',1,1); INSERT INTO control_tenant_shard_assignments(environment_id,record_kind,tenant_id,data_role,residency_partition,shard_id,assignment_generation,state,isolation_policy,residency_policy_id,source_operation_id,idempotency_key,created_at,updated_at) VALUES ('env-a','placement_policy','tenant','__policy__','default','__policy__',1,'active','shared_pool','default','op-a','key-a',1,1)"
  );
  type Bound = { statement: string; params: SQLInputValue[] };
  database = {
    prepare(statement: string) {
      return {
        bind(...params: unknown[]) {
          return {
            statement,
            params: params as SQLInputValue[],
            async first<T>() {
              return (sql.prepare(statement).get(...(params as SQLInputValue[])) as T) ?? null;
            },
            async run() {
              const result = sql.prepare(statement).run(...(params as SQLInputValue[]));
              return { success: true, meta: { changes: Number(result.changes) } };
            },
          };
        },
      };
    },
    async batch(statements: Bound[]) {
      sql.exec('BEGIN');
      try {
        const results = statements.map(({ statement, params }) => ({
          success: true,
          results: sql.prepare(statement).all(...params),
        }));
        sql.exec('COMMIT');
        return results;
      } catch (error) {
        sql.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as ControlEnv['CONTROL_DB'];
});
afterEach(() => sql.close());

const participants = [
  { resourceId: 'core', snapshotId: 'core-snapshot' },
  { resourceId: 'pii', snapshotId: 'pii-snapshot' },
];
const cronWriter = crypto.randomUUID();
const admitRequest = {
  action: 'admit',
  tenantId: 'tenant',
  operationId: 'backup',
  boundaryId: 'ab'.repeat(32),
  inventoryDigest: 'cd'.repeat(32),
  participants,
};

async function acquireEnvironmentPermit(permitId: string, now: number) {
  return controlTenantMutationPermit({
    database,
    environmentId: 'env-a',
    caller: 'ar-management',
    scope: 'environment',
    action: 'acquire',
    request: { permitId },
    now,
  });
}

it('waits for an in-flight environment writer to finish and then holds the boundary', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  let clock = 100;
  const sleeps: number[] = [];
  const result = await controlTenantBackupBoundary({
    database,
    environmentId: 'env-a',
    caller: 'ar-management',
    now: 100,
    request: admitRequest,
    drainWait: {
      now: () => clock,
      async sleep(ms) {
        sleeps.push(ms);
        clock += ms;
        // The writer finishes during the second pause.
        if (sleeps.length === 2)
          await controlTenantMutationPermit({
            database,
            environmentId: 'env-a',
            caller: 'ar-management',
            scope: 'environment',
            action: 'complete',
            request: { permitId: cronWriter },
            now: clock,
          });
      },
    },
  });
  expect(sleeps).toEqual([
    TENANT_BACKUP_BOUNDARY_DRAIN_RETRY_MS,
    TENANT_BACKUP_BOUNDARY_DRAIN_RETRY_MS,
  ]);
  expect(result.boundary).toMatchObject({
    state: 'held',
    held_at: 100 + 2 * TENANT_BACKUP_BOUNDARY_DRAIN_RETRY_MS,
    deadline_at: 5100,
  });
  // A writer arriving while the boundary drained was refused, so it could not prolong the wait.
  expect(await acquireEnvironmentPermit(crypto.randomUUID(), 101)).toEqual({ admitted: false });
});

it('gives up while half of the admission window is still left for the participants', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  let clock = 100;
  let sleeps = 0;
  const result = await controlTenantBackupBoundary({
    database,
    environmentId: 'env-a',
    caller: 'ar-management',
    now: 100,
    request: admitRequest,
    drainWait: {
      now: () => clock,
      async sleep(ms) {
        sleeps += 1;
        clock += ms;
      },
    },
  });
  expect(result).toMatchObject({ boundary: null, accepted: false });
  // The last hold attempt still leaves at least half of the 5 s window for the snapshots.
  expect(sleeps).toBe(10);
  expect(clock).toBe(2600);
  expect(5100 - clock).toBeGreaterThanOrEqual(TENANT_BACKUP_BOUNDARY_DRAIN_MIN_REMAINING_MS);
  expect(
    sql
      .prepare(
        "SELECT state FROM control_backup_boundaries WHERE boundary_kind='mutation_boundary'"
      )
      .get()?.state
  ).toBe('draining');
});

it('keeps a single attempt for a fixed storage-test clock without a drain wait', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  const result = await controlTenantBackupBoundary({
    database,
    environmentId: 'env-a',
    caller: 'ar-management',
    now: 100,
    request: admitRequest,
  });
  expect(result.boundary).toBeNull();
});

const boundaryIdentity = {
  tenantId: 'tenant',
  operationId: 'backup',
  boundaryId: 'ab'.repeat(32),
  inventoryDigest: 'cd'.repeat(32),
};
async function boundaryRpc(request: Record<string, unknown>, now: number) {
  return controlTenantBackupBoundary({
    database,
    environmentId: 'env-a',
    caller: 'ar-management',
    now,
    request: { ...boundaryIdentity, ...request },
  });
}
function rowsByOperation(): Record<string, Record<string, unknown>> {
  return Object.fromEntries(
    (
      sql
        .prepare(
          "SELECT operation_id,state,created_at,deadline_at,held_at FROM control_backup_boundaries WHERE boundary_kind='mutation_boundary'"
        )
        .all() as Array<Record<string, unknown>>
    ).map((row) => [String(row.operation_id), row])
  );
}
async function completeEnvironmentPermit(permitId: string, now: number) {
  await controlTenantMutationPermit({
    database,
    environmentId: 'env-a',
    caller: 'ar-management',
    scope: 'environment',
    action: 'complete',
    request: { permitId },
    now,
  });
}

it('re-arms an aborted boundary that was never held and then holds it', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary).toBeNull();
  await boundaryRpc({ action: 'abort' }, 101);
  expect(rowsByOperation().backup).toMatchObject({ state: 'aborted', held_at: null });
  await completeEnvironmentPermit(cronWriter, 150);
  // Same deterministic id on retry: a fresh window, the first attempt's plan reused, then held.
  expect((await boundaryRpc({ action: 'admit', participants }, 200)).boundary).toMatchObject({
    state: 'held',
    created_at: 200,
    deadline_at: 5200,
    held_at: 200,
  });
  expect(
    sql
      .prepare(
        "SELECT count(*) n FROM control_backup_boundaries WHERE boundary_kind='mutation_boundary' AND participants_json IS NOT NULL"
      )
      .get()?.n
  ).toBe(1);
});

it('never holds a re-armed boundary whose stored plan differs from this admission', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary).toBeNull();
  await boundaryRpc({ action: 'abort' }, 101);
  await completeEnvironmentPermit(cronWriter, 150);
  const changed = [{ resourceId: 'core', snapshotId: 'other-snapshot' }];
  await expect(boundaryRpc({ action: 'admit', participants: changed }, 200)).rejects.toThrow(
    'backup_boundary_terminal'
  );
  expect(rowsByOperation().backup).toMatchObject({ state: 'draining', held_at: null });
});

it('never re-arms a boundary that was held before it was aborted', async () => {
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary?.state).toBe('held');
  await boundaryRpc({ action: 'abort' }, 101);
  await expect(boundaryRpc({ action: 'admit', participants }, 200)).rejects.toThrow(
    'backup_boundary_terminal'
  );
  expect(rowsByOperation().backup).toMatchObject({ state: 'aborted', held_at: 100 });
  // The schema refuses it too, whatever the caller does.
  expect(() =>
    sql
      .prepare(
        "UPDATE control_backup_boundaries SET state='draining',created_at=200,deadline_at=5200 WHERE boundary_kind='mutation_boundary'"
      )
      .run()
  ).toThrow();
});

it('never re-arms a released boundary', async () => {
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary?.state).toBe('held');
  expect((await boundaryRpc({ action: 'acknowledgeAll', participants }, 101)).accepted).toBe(true);
  expect((await boundaryRpc({ action: 'release' }, 102)).boundary?.state).toBe('released');
  await expect(boundaryRpc({ action: 'admit', participants }, 200)).rejects.toThrow(
    'backup_boundary_terminal'
  );
  expect(rowsByOperation().backup).toMatchObject({ state: 'released', created_at: 100 });
  expect(() =>
    sql
      .prepare(
        "UPDATE control_backup_boundaries SET state='draining',created_at=200,deadline_at=5200 WHERE boundary_kind='mutation_boundary'"
      )
      .run()
  ).toThrow();
});

it('does not re-arm while another boundary of the tenant is active', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary).toBeNull();
  await boundaryRpc({ action: 'abort' }, 101);
  const other = { operationId: 'other-backup', boundaryId: 'ef'.repeat(32) };
  expect((await boundaryRpc({ ...other, action: 'admit', participants }, 102)).boundary).toBeNull();
  expect((await boundaryRpc({ action: 'admit', participants }, 103)).boundary).toBeNull();
  expect(rowsByOperation()).toMatchObject({
    backup: { state: 'aborted', created_at: 100 },
    'other-backup': { state: 'draining' },
  });
});

it('enforces valid deadline window offsets and rejects non-standard windows via CHECK', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary).toBeNull();
  expect(() =>
    sql
      .prepare(
        "UPDATE control_backup_boundaries SET created_at=200,deadline_at=5100 WHERE boundary_kind='mutation_boundary'"
      )
      .run()
  ).toThrow();
  await boundaryRpc({ action: 'abort' }, 101);
  expect(() =>
    sql
      .prepare(
        "UPDATE control_backup_boundaries SET deadline_at=created_at+7000 WHERE boundary_kind='mutation_boundary'"
      )
      .run()
  ).toThrow();
});

it('creates the boundary with the window the admission names', async () => {
  const result = await boundaryRpc({ action: 'admit', participants, deadlineMs: 15_000 }, 100);
  expect(result.boundary).toMatchObject({ state: 'held', created_at: 100, deadline_at: 15_100 });
});

it('re-arms an aborted attempt with the window of the new admission', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary).toBeNull();
  await boundaryRpc({ action: 'abort' }, 101);
  await completeEnvironmentPermit(cronWriter, 150);
  expect(
    (await boundaryRpc({ action: 'admit', participants, deadlineMs: 60_000 }, 200)).boundary
  ).toMatchObject({ state: 'held', created_at: 200, deadline_at: 60_200 });
});

it.each([7_000, 2_000, '15000', null, -5_000])(
  'refuses an admission window that is not one of the choices (%s)',
  async (deadlineMs) => {
    await expect(boundaryRpc({ action: 'admit', participants, deadlineMs }, 100)).rejects.toThrow(
      'invalid_backup_boundary_request'
    );
    expect(
      sql
        .prepare(
          "SELECT count(*) n FROM control_backup_boundaries WHERE boundary_kind='mutation_boundary'"
        )
        .get()?.n
    ).toBe(0);
  }
);

it('takes a window only on admit', async () => {
  await expect(boundaryRpc({ action: 'begin', deadlineMs: 15_000 }, 100)).rejects.toThrow(
    'invalid_backup_boundary_request'
  );
  await expect(
    boundaryRpc({ action: 'plan', participants, deadlineMs: 15_000 }, 100)
  ).rejects.toThrow('invalid_backup_boundary_request');
});

it('waits for writers over half of a longer window', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  let clock = 100;
  let sleeps = 0;
  const result = await controlTenantBackupBoundary({
    database,
    environmentId: 'env-a',
    caller: 'ar-management',
    now: 100,
    request: { ...admitRequest, deadlineMs: 15_000 },
    drainWait: {
      now: () => clock,
      async sleep(ms) {
        sleeps += 1;
        clock += ms;
      },
    },
  });
  expect(result).toMatchObject({ boundary: null, accepted: false });
  // Half of the 15 s window stays for the snapshots: 7.5 s of waiting, 30 pauses.
  expect(sleeps).toBe(30);
  expect(clock).toBe(7_600);
  expect(15_100 - clock).toBeGreaterThanOrEqual(tenantBackupBoundaryDrainMinRemainingMs(15_000));
});

function receiptCount(): unknown {
  return sql
    .prepare(
      "SELECT COALESCE(SUM(receipt_count), 0) AS n FROM control_backup_boundaries WHERE boundary_kind='mutation_boundary'"
    )
    .get()?.n;
}
it('records every receipt and releases in one batch', async () => {
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary?.state).toBe('held');
  const result = await boundaryRpc({ action: 'acknowledgeAllAndRelease', participants }, 101);
  expect(result).toMatchObject({
    accepted: true,
    boundary: {
      id: 'ab'.repeat(32),
      tenant_id: 'tenant',
      state: 'released',
      held_at: 100,
      released_at: 101,
    },
  });
  expect(receiptCount()).toBe(2);
  // A lost response replays to the same immutable release.
  expect(
    (await boundaryRpc({ action: 'acknowledgeAllAndRelease', participants }, 102)).boundary
  ).toMatchObject({ state: 'released', released_at: 101 });
  // A replay with a list that is not the plan is refused, as readReleased refuses it.
  for (const list of [
    [participants[0]],
    [participants[0], { resourceId: 'pii', snapshotId: 'other-snapshot' }],
  ])
    expect(
      await boundaryRpc({ action: 'acknowledgeAllAndRelease', participants: list }, 103)
    ).toEqual({ environmentId: 'env-a', boundary: null, accepted: false });
});
it('refuses the combined release past the deadline and keeps no receipt', async () => {
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary?.deadline_at).toBe(
    5100
  );
  expect(await boundaryRpc({ action: 'acknowledgeAllAndRelease', participants }, 5100)).toEqual({
    environmentId: 'env-a',
    boundary: null,
    accepted: false,
  });
  expect(receiptCount()).toBe(0);
  expect(rowsByOperation().backup).toMatchObject({ state: 'held' });
});
it('refuses the combined release of an aborted boundary', async () => {
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary?.state).toBe('held');
  await boundaryRpc({ action: 'abort' }, 101);
  expect(
    (await boundaryRpc({ action: 'acknowledgeAllAndRelease', participants }, 102)).boundary
  ).toBeNull();
  expect(receiptCount()).toBe(0);
  expect(rowsByOperation().backup).toMatchObject({ state: 'aborted' });
});
it('refuses the combined release without every planned receipt', async () => {
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary?.state).toBe('held');
  // Only part of the plan, or a different snapshot: the receipts are refused, so is the release.
  for (const list of [
    [participants[0]],
    [participants[0], { resourceId: 'pii', snapshotId: 'other-snapshot' }],
  ])
    expect(
      (await boundaryRpc({ action: 'acknowledgeAllAndRelease', participants: list }, 101)).boundary
    ).toBeNull();
  expect(receiptCount()).toBe(0);
  // Even with every receipt already recorded, a list that is not the plan does not release.
  expect((await boundaryRpc({ action: 'acknowledgeAll', participants }, 102)).accepted).toBe(true);
  expect(
    (
      await boundaryRpc(
        { action: 'acknowledgeAllAndRelease', participants: [participants[0]] },
        103
      )
    ).boundary
  ).toBeNull();
  expect(rowsByOperation().backup).toMatchObject({ state: 'held' });
  expect(
    (await boundaryRpc({ action: 'acknowledgeAllAndRelease', participants }, 104)).boundary?.state
  ).toBe('released');
});
it('refuses a combined release without its participant list', async () => {
  await expect(boundaryRpc({ action: 'acknowledgeAllAndRelease' }, 100)).rejects.toThrow(
    'invalid_backup_boundary_request'
  );
});

it('keeps the window of a boundary another admission already created', async () => {
  expect(await acquireEnvironmentPermit(cronWriter, 90)).toEqual({ admitted: true });
  expect((await boundaryRpc({ action: 'admit', participants }, 100)).boundary).toBeNull();
  await completeEnvironmentPermit(cronWriter, 150);
  // Still draining from the first call: its 5 s window stands, whatever this call asks.
  expect(
    (await boundaryRpc({ action: 'admit', participants, deadlineMs: 60_000 }, 200)).boundary
  ).toMatchObject({ state: 'held', created_at: 100, deadline_at: 5_100 });
});
