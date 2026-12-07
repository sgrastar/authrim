import {
  readMigrationSource,
  readRenderedMigrationSql,
} from '../../../../../../test/helpers/migration-source.mjs';
import {
  startTenantBackupSnapshotBoundary,
  TenantBackupBoundaryFailure,
} from '../snapshot-boundary';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

import { beforeEach, afterEach, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../../db/adapter';
import {
  TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS,
  TenantBackupMutationAdmission,
} from '../mutation-admission';
import { TenantBackupBoundaryReceipts } from '../boundary-receipts';
let db: DatabaseSync;
let adapter: Pick<DatabaseAdapter, 'queryOne' | 'execute'>;
let admission: TenantBackupMutationAdmission;
beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const file of ['001_0_5_0_control_baseline.sql', '004_backup_boundary_rearm.sql'])
    db.exec(
      readRenderedMigrationSql(
        new URL('../../../../../../migrations/control/d1/', import.meta.url),
        file
      )
    );
  adapter = {
    async queryOne<T>(sql: string, params: unknown[] = []) {
      return (db.prepare(sql).get(...(params as SQLInputValue[])) as T) ?? null;
    },
    async execute(sql: string, params: unknown[] = []) {
      return {
        success: true,
        rowsAffected: Number(db.prepare(sql).run(...(params as SQLInputValue[])).changes),
      };
    },
  };
  admission = new TenantBackupMutationAdmission(adapter);
});
afterEach(() => db.close());
const boundary = {
  id: 'boundary',
  tenantId: 'a',
  operationId: 'backup',
  inventoryDigest: 'ab'.repeat(32),
  now: 100,
};
it('backfills the former boundary timestamp when upgrading existing held and released rows', () => {
  const legacy = new DatabaseSync(':memory:');
  try {
    for (const file of [
      '005_tenant_backup_mutation_admission.sql',
      '006_tenant_backup_mutation_environment_scope.sql',
    ])
      legacy.exec(
        readMigrationSource(
          new URL(`../../../../../../migrations/control/d1/`, import.meta.url),
          `${file}`
        )
      );
    const insert = legacy.prepare(
      `INSERT INTO tenant_backup_mutation_boundaries
       (id,tenant_id,operation_id,inventory_digest,state,created_at,deadline_at,released_at)
       VALUES (?,?,?,?,?,?,?,?)`
    );
    insert.run('held', 'a', 'backup-a', 'ab'.repeat(32), 'held', 100, 2100, null);
    insert.run('released', 'b', 'backup-b', 'cd'.repeat(32), 'released', 200, 2200, 350);
    legacy.exec(
      readMigrationSource(
        new URL('../../../../../../migrations/control/d1/', import.meta.url),
        '010_tenant_backup_snapshot_timestamp.sql'
      )
    );
    expect(
      legacy.prepare('SELECT id,held_at FROM tenant_backup_mutation_boundaries ORDER BY id').all()
    ).toEqual([
      { id: 'held', held_at: 100 },
      { id: 'released', held_at: 350 },
    ]);
  } finally {
    legacy.close();
  }
});
it('drains existing writers, excludes new writers, and isolates other tenants', async () => {
  expect(await admission.acquire('a', 'writer', 99)).toBe(true);
  expect((await admission.begin(boundary))?.deadline_at).toBe(5100);
  expect(await admission.acquire('a', 'new', 101)).toBe(false);
  expect(await admission.acquire('b', 'other', 101)).toBe(true);
  expect(await admission.acquire('a', 'writer', 101)).toBe(true);
  expect(await admission.hold('a', 'boundary', 102)).toBeNull();
  await admission.complete('b', 'writer', 102);
  expect(await admission.hold('a', 'boundary', 103)).toBeNull();
  await admission.complete('a', 'writer', 104);
  expect(await admission.hold('a', 'boundary', 105)).toMatchObject({ state: 'held', held_at: 105 });
  expect(await admission.acquire('a', 'new', 106)).toBe(false);
  expect(await admission.acquire('a', 'writer', 106)).toBe(false);
  await admission.abort('a', 'boundary', 107);
  expect(await admission.acquire('a', 'new', 108)).toBe(true);
  expect(await admission.hold('a', 'boundary', 109)).toBeNull();
});
it('stops counting a permit its writer never completed once the permit lease has passed', async () => {
  // The writer's Worker stopped mid-effect: its permit is never completed.
  expect(await admission.acquire('a', 'abandoned', 99)).toBe(true);
  const late = 99 + TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS;
  expect(await admission.begin({ ...boundary, now: late - 10 })).not.toBeNull();
  expect(await admission.hold('a', 'boundary', late - 9)).toBeNull();
  await admission.abort('a', 'boundary', late - 8);
  expect(await admission.begin({ ...boundary, id: 'after-lease', now: late + 1 })).not.toBeNull();
  expect(await admission.hold('a', 'after-lease', late + 2)).toMatchObject({ state: 'held' });
});
it('never treats an unresolved permit as complete or extends a retried admission deadline', async () => {
  expect(await admission.acquire('a', 'unknown-completion', 1)).toBe(true);
  await admission.begin(boundary);
  const restarted = new TenantBackupMutationAdmission(adapter);
  expect((await restarted.begin({ ...boundary, now: 5099 }))?.deadline_at).toBe(5100);
  expect(await restarted.hold('a', 'boundary', 5100)).toBeNull();
  expect(await restarted.acquire('a', 'after-timeout', 5100)).toBe(true);
  // Past its deadline the never-held attempt is re-armed with a fresh window instead of being
  // refused forever; give it up again so another attempt can be admitted.
  expect(await restarted.begin({ ...boundary, now: 5101 })).toMatchObject({
    state: 'draining',
    created_at: 5101,
    deadline_at: 10101,
  });
  await restarted.abort('a', 'boundary', 5101);
  expect((await restarted.begin({ ...boundary, id: 'retry-boundary', now: 5102 }))?.state).toBe(
    'draining'
  );
  await restarted.complete('a', 'after-timeout', 5103);
  expect(await restarted.hold('a', 'retry-boundary', 5104)).toBeNull();
  await restarted.complete('a', 'unknown-completion', 5105);
  expect((await restarted.hold('a', 'retry-boundary', 5106))?.state).toBe('held');
});
it('re-arms only an aborted attempt that was never held, when no other boundary is active', async () => {
  const stateOf = (id: string) =>
    db.prepare('SELECT state FROM tenant_backup_mutation_boundaries WHERE id=?').get(id)?.state;
  expect(await admission.acquire('a', 'writer', 99)).toBe(true);
  expect(await admission.begin(boundary)).toMatchObject({ state: 'draining' });
  expect(await admission.hold('a', 'boundary', 101)).toBeNull();
  await admission.abort('a', 'boundary', 102);
  // Same deterministic id after a writers-pending failure: a fresh draining window, then held.
  expect(await admission.begin({ ...boundary, now: 200 })).toMatchObject({
    state: 'draining',
    created_at: 200,
    deadline_at: 5200,
    held_at: null,
  });
  await admission.complete('a', 'writer', 201);
  expect(await admission.hold('a', 'boundary', 202)).toMatchObject({ state: 'held' });
  await admission.abort('a', 'boundary', 203);
  // Once held, participants may have started snapshots: never re-armed.
  expect(await admission.begin({ ...boundary, now: 300 })).toBeNull();
  expect(stateOf('boundary')).toBe('aborted');

  // Not re-armed while another boundary of the tenant is active, nor under another identity.
  expect(await admission.begin({ ...boundary, id: 'second', now: 400 })).not.toBeNull();
  await admission.abort('a', 'second', 401);
  expect(await admission.begin({ ...boundary, id: 'third', now: 402 })).not.toBeNull();
  expect(await admission.begin({ ...boundary, id: 'second', now: 403 })).toBeNull();
  expect(stateOf('second')).toBe('aborted');
  await admission.abort('a', 'third', 404);
  expect(
    await admission.begin({ ...boundary, id: 'second', operationId: 'other', now: 405 })
  ).toBeNull();
  expect(
    await admission.begin({ ...boundary, id: 'second', inventoryDigest: 'cd'.repeat(32), now: 405 })
  ).toBeNull();
  expect(stateOf('second')).toBe('aborted');
});
it('allows only the never-held re-arm transition in the boundary triggers', () => {
  const insert = (id: string, state: string, heldAt: number | null, releasedAt: number | null) => {
    db.prepare(
      `INSERT INTO tenant_backup_mutation_boundaries
       (id,tenant_id,operation_id,inventory_digest,state,created_at,deadline_at,environment_id)
       VALUES (?,?,?,?,'draining',100,5100,'legacy')`
    ).run(id, `tenant-${id}`, 'backup', 'ab'.repeat(32));
    if (state === 'released')
      db.prepare(
        'INSERT INTO tenant_backup_boundary_plans(boundary_id,participants_json,participant_count) VALUES (?,\'[{"resourceId":"r","snapshotId":"s"}]\',1)'
      ).run(id);
    if (heldAt !== null)
      db.prepare(
        "UPDATE tenant_backup_mutation_boundaries SET state='held',held_at=? WHERE id=?"
      ).run(heldAt, id);
    if (state === 'released') {
      db.prepare(
        "INSERT INTO tenant_backup_boundary_receipts(boundary_id,resource_id,snapshot_id,acknowledged_at) VALUES (?,'r','s',155)"
      ).run(id);
      db.prepare(
        "UPDATE tenant_backup_mutation_boundaries SET state='released',released_at=? WHERE id=?"
      ).run(releasedAt, id);
    } else if (state === 'aborted')
      db.prepare("UPDATE tenant_backup_mutation_boundaries SET state='aborted' WHERE id=?").run(id);
  };
  const rearm = (id: string) =>
    db
      .prepare(
        "UPDATE tenant_backup_mutation_boundaries SET state='draining',created_at=200,deadline_at=5200 WHERE id=?"
      )
      .run(id);
  insert('never-held', 'aborted', null, null);
  insert('was-held', 'aborted', 150, null);
  insert('released', 'released', 150, 160);
  insert('active', 'draining', null, null);
  expect(() => rearm('was-held')).toThrow('backup_mutation_boundary_regression');
  expect(() => rearm('released')).toThrow('backup_mutation_boundary_regression');
  // created_at/deadline_at stay immutable outside the re-arm transition.
  expect(() =>
    db
      .prepare(
        "UPDATE tenant_backup_mutation_boundaries SET created_at=200,deadline_at=5200 WHERE id='active'"
      )
      .run()
  ).toThrow('backup_mutation_boundary_identity');
  expect(() =>
    db
      .prepare(
        "UPDATE tenant_backup_mutation_boundaries SET created_at=200,deadline_at=5200 WHERE id='never-held'"
      )
      .run()
  ).toThrow('backup_mutation_boundary_identity');
  // Identity stays immutable even in the re-arm transition.
  expect(() =>
    db
      .prepare(
        "UPDATE tenant_backup_mutation_boundaries SET state='draining',operation_id='other' WHERE id='never-held'"
      )
      .run()
  ).toThrow('backup_mutation_boundary_identity');
  expect(() =>
    db
      .prepare(
        "UPDATE tenant_backup_mutation_boundaries SET state='draining',environment_id='env-x' WHERE id='never-held'"
      )
      .run()
  ).toThrow('backup_mutation_boundary_environment_identity');
  // Aborted never goes anywhere but back to draining, and held never returns to draining.
  expect(() =>
    db
      .prepare("UPDATE tenant_backup_mutation_boundaries SET state='held' WHERE id='never-held'")
      .run()
  ).toThrow();
  expect(() =>
    db
      .prepare(
        "UPDATE tenant_backup_mutation_boundaries SET state='held',held_at=300 WHERE id='never-held'"
      )
      .run()
  ).toThrow('backup_mutation_boundary_regression');
  db.prepare(
    "UPDATE tenant_backup_mutation_boundaries SET state='held',held_at=300 WHERE id='active'"
  ).run();
  expect(() =>
    db
      .prepare("UPDATE tenant_backup_mutation_boundaries SET state='draining' WHERE id='active'")
      .run()
  ).toThrow('backup_mutation_boundary_regression');
  rearm('never-held');
  expect(
    db
      .prepare(
        "SELECT state,created_at,deadline_at,held_at FROM tenant_backup_mutation_boundaries WHERE id='never-held'"
      )
      .get()
  ).toEqual({ state: 'draining', created_at: 200, deadline_at: 5200, held_at: null });
});
it.each(['tenant', 'environment'] as const)(
  'strict SAML DR retains an old uncompleted %s permit until explicit completion',
  async (scope) => {
    const strict = new TenantBackupMutationAdmission(adapter, 'legacy', false, true);
    const acquire =
      scope === 'tenant'
        ? strict.acquire('a', 'still-running', 1)
        : strict.acquireEnvironment('still-running', 1);
    expect(await acquire).toBe(true);
    const later = TENANT_BACKUP_MUTATION_PERMIT_LEASE_MS * 10;
    expect(await strict.begin({ ...boundary, now: later })).not.toBeNull();
    expect(await strict.hold('a', 'boundary', later + 1)).toBeNull();
    if (scope === 'tenant') await strict.complete('a', 'still-running', later + 2);
    else await strict.completeEnvironment('still-running', later + 2);
    expect(await strict.hold('a', 'boundary', later + 3)).toMatchObject({ state: 'held' });
  }
);
it('rejects overlapping attempts, changed identity and stale completion reuse', async () => {
  await admission.begin(boundary);
  expect(await admission.begin({ ...boundary, id: 'competing', now: 101 })).toBeNull();
  expect(
    await admission.begin({ ...boundary, inventoryDigest: 'cd'.repeat(32), now: 101 })
  ).toBeNull();
  await admission.abort('b', 'boundary', 102);
  expect(await admission.acquire('a', 'writer', 103)).toBe(false);
  await admission.abort('a', 'boundary', 104);
  expect(await admission.acquire('a', 'writer', 105)).toBe(true);
  await admission.complete('a', 'writer', 106);
  await admission.complete('a', 'writer', 107);
  expect(
    db.prepare('SELECT completed_at FROM tenant_backup_mutation_permits').get()?.completed_at
  ).toBe(106);
  expect(() => db.exec('UPDATE tenant_backup_mutation_permits SET completed_at=NULL')).toThrow();
  expect(await admission.acquire('a', 'writer', 108)).toBe(false);
});

it('recovers an uncertain permit acquisition without adding another active writer', async () => {
  let loseResponse = true;
  const uncertain = new TenantBackupMutationAdmission({
    ...adapter,
    async queryOne<T>(sql: string, params?: unknown[]) {
      const result = await adapter.queryOne<T>(sql, params);
      if (loseResponse && sql.startsWith('INSERT INTO tenant_backup_mutation_permits')) {
        loseResponse = false;
        throw new Error('lost response');
      }
      return result;
    },
  });
  await expect(uncertain.acquire('a', 'private-permit', 1)).rejects.toThrow('lost response');
  await admission.begin(boundary);
  expect(await new TenantBackupMutationAdmission(adapter).acquire('a', 'private-permit', 101)).toBe(
    true
  );
  expect(
    db
      .prepare('SELECT count(*) n FROM tenant_backup_mutation_permits WHERE completed_at IS NULL')
      .get()?.n
  ).toBe(1);
  expect(await admission.hold('a', 'boundary', 102)).toBeNull();
  await admission.complete('a', 'private-permit', 103);
  expect((await admission.hold('a', 'boundary', 104))?.state).toBe('held');
});

it('refuses an acquisition that arrives after its writer already completed the permit it gave up on', async () => {
  // The writer lost the reply of its acquisition twice and closed the permit it could not see.
  await admission.complete('a', 'abandoned-permit', 1);
  await admission.completeEnvironment('abandoned-environment-permit', 1);
  expect(await admission.acquire('a', 'abandoned-permit', 2)).toBe(false);
  expect(await admission.acquireEnvironment('abandoned-environment-permit', 2)).toBe(false);
  expect(
    (
      await adapter.queryOne<{ n: number }>(
        'SELECT count(*) AS n FROM tenant_backup_mutation_permits WHERE completed_at IS NULL'
      )
    )?.n
  ).toBe(0);
  // A permit nobody closed is admitted as before.
  expect(await admission.acquire('a', 'other-permit', 3)).toBe(true);
});

it('drains shared writes for every tenant in the environment without blocking other environments', async () => {
  const first = new TenantBackupMutationAdmission(adapter, 'env-a');
  const other = new TenantBackupMutationAdmission(adapter, 'env-b');
  expect(await first.acquireEnvironment('shared-settings', 1)).toBe(true);
  await first.begin({ ...boundary, id: 'tenant-a-boundary' });
  await first.begin({ ...boundary, id: 'tenant-b-boundary', tenantId: 'b' });
  await other.begin({ ...boundary, id: 'other-environment' });
  expect(await first.hold('a', 'tenant-a-boundary', 101)).toBeNull();
  expect(await first.hold('b', 'tenant-b-boundary', 101)).toBeNull();
  expect((await other.hold('a', 'other-environment', 101))?.state).toBe('held');
  expect(await first.acquireEnvironment('new-shared-write', 102)).toBe(false);
  await other.completeEnvironment('shared-settings', 103);
  expect(await first.hold('a', 'tenant-a-boundary', 104)).toBeNull();
  await first.completeEnvironment('shared-settings', 105);
  expect((await first.hold('a', 'tenant-a-boundary', 106))?.state).toBe('held');
  expect((await first.hold('b', 'tenant-b-boundary', 106))?.state).toBe('held');
  await first.abort('a', 'tenant-a-boundary', 107);
  expect(await first.acquireEnvironment('new-shared-write', 108)).toBe(false);
  await first.abort('b', 'tenant-b-boundary', 109);
  expect(await first.acquireEnvironment('new-shared-write', 110)).toBe(true);
});

it('does not silently ignore unresolved permits created before environment scoping', async () => {
  await admission.acquire('legacy-tenant', 'legacy-writer', 1);
  const scoped = new TenantBackupMutationAdmission(adapter, 'env-a');
  await scoped.begin(boundary);
  expect(await scoped.hold('a', boundary.id, 101)).toBeNull();
  await admission.complete('legacy-tenant', 'legacy-writer', 102);
  expect((await scoped.hold('a', boundary.id, 103))?.state).toBe('held');
});

const receiptIdentity = {
  environmentId: 'legacy',
  tenantId: 'a',
  boundaryId: 'boundary',
  operationId: 'backup',
  inventoryDigest: 'ab'.repeat(32),
};
const participants = [
  { resourceId: 'core', snapshotId: 'core-snapshot' },
  { resourceId: 'pii', snapshotId: 'pii-snapshot' },
];
it('releases a frozen two-store boundary only after both receipts, including restart and lost responses', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  await admission.begin(boundary);
  expect(await receipts.plan(receiptIdentity, participants, 101)).toBe(true);
  expect(await receipts.plan(receiptIdentity, [...participants].reverse(), 102)).toBe(true);
  expect(await receipts.plan(receiptIdentity, participants.slice(0, 1), 103)).toBe(false);
  expect(await receipts.acknowledge(receiptIdentity, participants[0], 104)).toBe(false);
  await admission.hold('a', 'boundary', 105);
  expect(await receipts.release(receiptIdentity, 106)).toBeNull();
  expect(await receipts.acknowledge(receiptIdentity, participants[0], 107)).toBe(true);
  expect(await receipts.release(receiptIdentity, 108)).toBeNull();
  expect(await admission.acquire('a', 'blocked', 108)).toBe(false);
  const restarted = new TenantBackupBoundaryReceipts(adapter);
  expect(await restarted.acknowledge(receiptIdentity, participants[0], 109)).toBe(true);
  expect(await restarted.acknowledge(receiptIdentity, participants[1], 110)).toBe(true);
  expect((await restarted.release(receiptIdentity, 111))?.released_at).toBe(111);
  expect((await restarted.readReleased(receiptIdentity, participants, 112))?.held_at).toBe(105);
  expect((await restarted.release(receiptIdentity, 9999))?.released_at).toBe(111);
  expect(await admission.acquire('a', 'resumed', 112)).toBe(true);
  expect(() =>
    db.exec("UPDATE tenant_backup_mutation_boundaries SET released_at=112 WHERE id='boundary'")
  ).toThrow(/immutable/);
  expect(() =>
    db.exec("UPDATE tenant_backup_mutation_boundaries SET held_at=112 WHERE id='boundary'")
  ).toThrow(/held_at_invalid/);
});
it('rejects changed identities, unplanned snapshots, missing plans and late receipts or release', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  await admission.begin(boundary);
  expect(
    await receipts.plan({ ...receiptIdentity, environmentId: 'other' }, participants, 101)
  ).toBe(false);
  expect(await receipts.plan(receiptIdentity, participants, 101)).toBe(true);
  await admission.hold('a', 'boundary', 102);
  for (const identity of [
    { ...receiptIdentity, environmentId: 'other' },
    { ...receiptIdentity, tenantId: 'b' },
    { ...receiptIdentity, operationId: 'other' },
    { ...receiptIdentity, inventoryDigest: 'cd'.repeat(32) },
  ]) {
    expect(await receipts.acknowledge(identity, participants[0], 103)).toBe(false);
    expect(await receipts.release(identity, 104)).toBeNull();
  }
  expect(
    await receipts.acknowledge(receiptIdentity, { ...participants[0], snapshotId: 'other' }, 103)
  ).toBe(false);
  expect(
    await receipts.acknowledge(receiptIdentity, { resourceId: 'other', snapshotId: 'other' }, 103)
  ).toBe(false);
  expect(await receipts.acknowledge(receiptIdentity, participants[0], 104)).toBe(true);
  expect(await receipts.acknowledge(receiptIdentity, participants[1], 60100)).toBe(false);
  expect(await receipts.release(receiptIdentity, 60100)).toBeNull();
  expect(() =>
    db.exec(
      "UPDATE tenant_backup_mutation_boundaries SET state='released',released_at=110 WHERE id='boundary'"
    )
  ).toThrow(/incomplete/);
  expect(() => db.exec('DELETE FROM tenant_backup_boundary_receipts')).toThrow(/retained/);
  expect(() => db.exec("UPDATE tenant_backup_boundary_plans SET participants_json='[]'")).toThrow(
    /immutable/
  );
  await admission.begin({ ...boundary, id: 'no-plan', now: 60101 });
  await admission.hold('a', 'no-plan', 60102);
  expect(await receipts.release({ ...receiptIdentity, boundaryId: 'no-plan' }, 60103)).toBeNull();
  expect(() =>
    db.exec(
      "UPDATE tenant_backup_mutation_boundaries SET state='released',released_at=60103 WHERE id='no-plan'"
    )
  ).toThrow(/incomplete/);
});

it('does not release after deadline even with every receipt, or allow precompleted SQL insertion', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  await admission.begin(boundary);
  await receipts.plan(receiptIdentity, participants, 101);
  await admission.hold('a', 'boundary', 102);
  for (const participant of participants)
    await receipts.acknowledge(receiptIdentity, participant, 103);
  expect(await receipts.release(receiptIdentity, 60100)).toBeNull();
  expect(await admission.acquire('a', 'after-deadline', 60100)).toBe(true);
  await admission.abort('a', 'boundary', 60101);
  expect(await receipts.release(receiptIdentity, 60102)).toBeNull();
  expect(() =>
    db
      .prepare(
        `INSERT INTO tenant_backup_mutation_boundaries
    (id,tenant_id,operation_id,inventory_digest,state,created_at,deadline_at,released_at)
    VALUES ('forged','a','backup',?,'released',100,60100,101)`
      )
      .run('ab'.repeat(32))
  ).toThrow(/incomplete/);
});

it('coordinator waits for every participant and recovers a lost release without restarting stores', async () => {
  let starts = 0;
  let clock = 101;
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  const input = {
    identity: receiptIdentity,
    admission,
    receipts,
    signal: new AbortController().signal,
    now: () => clock,
    async assertReady() {},
    participants: participants.map((participant) => ({
      ...participant,
      async start(assertHeld: () => Promise<void>, boundaryUnixMs: number) {
        await assertHeld();
        expect(boundaryUnixMs).toBe(101);
        starts++;
        expect(await admission.acquire('a', 'during-start', clock)).toBe(false);
      },
    })),
  };
  expect((await startTenantBackupSnapshotBoundary(input)).state).toBe('released');
  expect(starts).toBe(2);
  clock = 9999;
  expect(
    (
      await startTenantBackupSnapshotBoundary({
        ...input,
        receipts: new TenantBackupBoundaryReceipts(adapter),
      })
    ).released_at
  ).toBe(101);
  expect(starts).toBe(2);
  expect(await admission.acquire('a', 'after-start', clock)).toBe(true);
});
it('coordinator aborts incomplete attempts after all starts settle and never revives them', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  let settle: () => void = () => {};
  let entered: () => void = () => {};
  const pending = new Promise<void>((resolve) => {
    settle = resolve;
  });
  const began = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const input = {
    identity: receiptIdentity,
    admission,
    receipts,
    signal: new AbortController().signal,
    now: () => 101,
    async assertReady() {},
    participants: [
      {
        ...participants[0],
        async start() {
          throw new Error('private source error');
        },
      },
      {
        ...participants[1],
        async start() {
          entered();
          await pending;
        },
      },
    ],
  };
  const operation = startTenantBackupSnapshotBoundary(input);
  const failure = expect(operation).rejects.toThrow('backup_snapshot_boundary_failed');
  await began;
  expect(
    db.prepare("SELECT state FROM tenant_backup_mutation_boundaries WHERE id='boundary'").get()
      ?.state
  ).toBe('held');
  settle();
  await failure;
  expect(
    db.prepare("SELECT state FROM tenant_backup_mutation_boundaries WHERE id='boundary'").get()
      ?.state
  ).toBe('aborted');
  expect(await admission.acquire('a', 'after-failure', 102)).toBe(true);
  await expect(startTenantBackupSnapshotBoundary(input)).rejects.toThrow(
    'backup_snapshot_boundary_failed'
  );
  expect(await receipts.readReleased(receiptIdentity, participants, 102)).toBeNull();
});
it('coordinator cannot admit while a writer is unresolved and rejects starts that run past deadline', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  let clock = 101;
  let starts = 0;
  const input = {
    identity: receiptIdentity,
    admission,
    receipts,
    signal: new AbortController().signal,
    now: () => clock,
    async assertReady() {},
    participants: participants.map((participant) => ({
      ...participant,
      async start() {
        starts++;
        clock = 99999;
      },
    })),
  };
  await admission.acquire('a', 'unresolved', 100);
  await expect(startTenantBackupSnapshotBoundary(input)).rejects.toThrow(
    'backup_snapshot_boundary_failed'
  );
  expect(starts).toBe(0);
  await admission.complete('a', 'unresolved', 101);
  await expect(
    startTenantBackupSnapshotBoundary({
      ...input,
      identity: { ...receiptIdentity, boundaryId: 'late' },
    })
  ).rejects.toThrow('backup_snapshot_boundary_failed');
  expect(
    await receipts.readReleased({ ...receiptIdentity, boundaryId: 'late' }, participants, clock)
  ).toBeNull();
});

it('coordinator failure carries step timings and the stable codes of rejected starts', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  let clock = 101;
  const input = {
    identity: receiptIdentity,
    admission,
    receipts,
    signal: new AbortController().signal,
    now: () => clock,
    async assertReady() {},
    participants: [
      {
        ...participants[0],
        async start() {
          // Runs well past the 5 s deadline.
          clock += 70_000;
        },
      },
      {
        ...participants[1],
        async start() {
          // Fits the code character set, yet is not a product code: it must not be logged.
          throw new Error('private_source_error');
        },
      },
    ],
  };
  const failure = await startTenantBackupSnapshotBoundary(input).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(TenantBackupBoundaryFailure);
  const { message, timings } = failure as TenantBackupBoundaryFailure;
  expect(message).toBe('backup_snapshot_boundary_failed:backup_boundary_participant_failed');
  expect(timings).toMatchObject({
    stage: 'start',
    verifySchemaMs: 0,
    admitMs: 0,
    drainMs: 0,
    startMs: [70_000, 0],
    participantCodes: ['backup_boundary_not_held', 'other'],
    sinceHoldMs: 70_000,
  });
  // No held-state check was given, so none ran inside the hold.
  expect(timings.checkMs).toBeUndefined();
  expect(timings.holdBudgetMs).toBeGreaterThan(0);
  // Source text never reaches the timings.
  expect(JSON.stringify(timings)).not.toContain('private');
});
function boundaryState(): string | undefined {
  return db.prepare("SELECT state FROM tenant_backup_mutation_boundaries WHERE id='boundary'").get()
    ?.state as string | undefined;
}
it('runs no readiness check while held, only before admission and after release', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  const statesAtCheck: Array<string | undefined> = [];
  const heldCalls: string[] = [];
  const counted = {
    plan: receipts.plan.bind(receipts),
    acknowledge: receipts.acknowledge.bind(receipts),
    acknowledgeAll: receipts.acknowledgeAll.bind(receipts),
    readReleased: receipts.readReleased.bind(receipts),
    release: receipts.release.bind(receipts),
    abort: receipts.abort.bind(receipts),
    async assertHeld(...args: Parameters<TenantBackupBoundaryReceipts['assertHeld']>) {
      heldCalls.push('assertHeld');
      return receipts.assertHeld(...args);
    },
  };
  const released = await startTenantBackupSnapshotBoundary({
    identity: receiptIdentity,
    admission,
    receipts: counted,
    signal: new AbortController().signal,
    now: () => 101,
    async assertReady() {
      statesAtCheck.push(boundaryState());
    },
    participants: participants.map((participant) => ({ ...participant, async start() {} })),
  });
  expect(released.state).toBe('released');
  // Once before admission (no row yet) and nothing until the release.
  expect(statesAtCheck).toEqual([undefined]);
  // The held state is not asked of Control during the hold either.
  expect(heldCalls).toEqual([]);
});
it('runs the held-state check once inside the hold, alongside the starts', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  const statesAtHeldCheck: Array<string | undefined> = [];
  const released = await startTenantBackupSnapshotBoundary({
    identity: receiptIdentity,
    admission,
    receipts,
    signal: new AbortController().signal,
    now: () => 101,
    async assertReady() {},
    async assertHeldInvariants() {
      statesAtHeldCheck.push(boundaryState());
    },
    participants: participants.map((participant) => ({ ...participant, async start() {} })),
  });
  expect(released.state).toBe('released');
  expect(statesAtHeldCheck).toEqual(['held']);
});
it('aborts the boundary when the held-state check fails, with its own code', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  const failure = await startTenantBackupSnapshotBoundary({
    identity: receiptIdentity,
    admission,
    receipts,
    signal: new AbortController().signal,
    now: () => 101,
    async assertReady() {},
    async assertHeldInvariants() {
      throw new Error('backup_identity_mapping_history_unsettled');
    },
    participants: participants.map((participant) => ({ ...participant, async start() {} })),
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(TenantBackupBoundaryFailure);
  expect((failure as TenantBackupBoundaryFailure).message).toBe(
    'backup_snapshot_boundary_failed:backup_identity_mapping_history_unsettled'
  );
  expect((failure as TenantBackupBoundaryFailure).timings).toMatchObject({
    stage: 'check',
    checkMs: 0,
  });
  expect(boundaryState()).toBe('aborted');
  expect(db.prepare('SELECT count(*) n FROM tenant_backup_boundary_receipts').get()?.n).toBe(0);
});
it('uses the combined receipts-and-release call when the port offers it', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  const calls: string[] = [];
  const port = {
    plan: receipts.plan.bind(receipts),
    acknowledge: receipts.acknowledge.bind(receipts),
    assertHeld: receipts.assertHeld.bind(receipts),
    readReleased: receipts.readReleased.bind(receipts),
    abort: receipts.abort.bind(receipts),
    async acknowledgeAll(...args: Parameters<TenantBackupBoundaryReceipts['acknowledgeAll']>) {
      calls.push('acknowledgeAll');
      return receipts.acknowledgeAll(...args);
    },
    async release(...args: Parameters<TenantBackupBoundaryReceipts['release']>) {
      calls.push('release');
      return receipts.release(...args);
    },
    async acknowledgeAllAndRelease(
      ...args: Parameters<TenantBackupBoundaryReceipts['acknowledgeAll']>
    ) {
      calls.push('acknowledgeAllAndRelease');
      return (await receipts.acknowledgeAll(...args)) ? receipts.release(args[0], args[2]) : null;
    },
  };
  let clock = 101;
  const input = {
    identity: receiptIdentity,
    admission,
    receipts: port,
    signal: new AbortController().signal,
    now: () => clock,
    async assertReady() {},
    participants: participants.map((participant) => ({ ...participant, async start() {} })),
  };
  expect((await startTenantBackupSnapshotBoundary(input)).state).toBe('released');
  expect(calls).toEqual(['acknowledgeAllAndRelease']);
  // A refused combined call aborts the attempt like a refused release.
  calls.length = 0;
  clock = 101;
  const refused = await startTenantBackupSnapshotBoundary({
    ...input,
    identity: { ...receiptIdentity, boundaryId: 'second' },
    receipts: { ...port, acknowledgeAllAndRelease: async () => null },
  }).catch((error: unknown) => error);
  expect((refused as Error).message).toBe(
    'backup_snapshot_boundary_failed:backup_boundary_release_rejected'
  );
  expect(calls).toEqual([]);
});
it('coordinator failure before the hold reports its stage without hold timings', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  await admission.acquire('a', 'unresolved', 100);
  const failure = await startTenantBackupSnapshotBoundary({
    identity: receiptIdentity,
    admission,
    receipts,
    signal: new AbortController().signal,
    now: () => 101,
    async assertReady() {},
    participants: participants.map((participant) => ({ ...participant, async start() {} })),
  }).catch((error: unknown) => error);
  expect(failure).toBeInstanceOf(TenantBackupBoundaryFailure);
  expect((failure as TenantBackupBoundaryFailure).message).toBe(
    'backup_snapshot_boundary_failed:backup_boundary_writers_pending'
  );
  expect((failure as TenantBackupBoundaryFailure).timings).toEqual({
    stage: 'admit',
    verifySchemaMs: 0,
    admitMs: 0,
  });
});

it('coordinator asks for the chosen admission window, and for none when it was not given', async () => {
  const receipts = new TenantBackupBoundaryReceipts(adapter);
  const windows: unknown[] = [];
  const port = {
    begin: admission.begin.bind(admission),
    hold: admission.hold.bind(admission),
    async admit(value: Record<string, unknown>) {
      windows.push(Object.hasOwn(value, 'deadlineMs') ? value.deadlineMs : 'none');
      return null;
    },
  };
  for (const deadlineMs of [15_000, undefined])
    await expect(
      startTenantBackupSnapshotBoundary({
        identity: receiptIdentity,
        admission: port,
        receipts,
        signal: new AbortController().signal,
        now: () => 101,
        async assertReady() {},
        participants: participants.map((participant) => ({ ...participant, async start() {} })),
        ...(deadlineMs === undefined ? {} : { deadlineMs }),
      })
    ).rejects.toThrow('backup_boundary_writers_pending');
  expect(windows).toEqual([15_000, 'none']);
});

it('recovers release persistence after an actual lost response and cannot abort another operation', async () => {
  let loseRelease = true;
  const receipts = new TenantBackupBoundaryReceipts({
    async queryOne<T>(sql: string, params: unknown[] = []) {
      const result = await adapter.queryOne<T>(sql, params);
      if (loseRelease && sql.includes("SET state='released'")) {
        loseRelease = false;
        throw new Error('lost release response');
      }
      return result;
    },
  });
  let starts = 0;
  const input = {
    identity: receiptIdentity,
    admission,
    receipts,
    signal: new AbortController().signal,
    now: () => 101,
    async assertReady() {},
    participants: participants.map((participant) => ({
      ...participant,
      async start() {
        starts++;
      },
    })),
  };
  await expect(startTenantBackupSnapshotBoundary(input)).rejects.toThrow(
    'backup_snapshot_boundary_failed'
  );
  expect((await startTenantBackupSnapshotBoundary(input)).state).toBe('released');
  expect(starts).toBe(2);
  await admission.begin({ ...boundary, id: 'other', now: 102 });
  await receipts.abort({ ...receiptIdentity, boundaryId: 'other', operationId: 'wrong' }, 103);
  expect((await admission.hold('a', 'other', 104))?.state).toBe('held');
});

it('coordinator checks schemas before admission and after release, never inside the hold', async () => {
  const events: string[] = [];
  const boundaryState = () =>
    String(
      db.prepare("SELECT state FROM tenant_backup_mutation_boundaries WHERE id='boundary'").get()
        ?.state ?? 'none'
    );
  const input = {
    identity: receiptIdentity,
    admission,
    receipts: new TenantBackupBoundaryReceipts(adapter),
    signal: new AbortController().signal,
    now: () => 101,
    async assertReady() {},
    participants: participants.map((participant) => ({
      ...participant,
      async start() {
        events.push(`start:${boundaryState()}`);
      },
      async verifySchema() {
        events.push(`verify:${boundaryState()}`);
      },
    })),
  };
  expect((await startTenantBackupSnapshotBoundary(input)).state).toBe('released');
  expect(events).toEqual([
    'verify:none',
    'verify:none',
    'start:held',
    'start:held',
    'verify:released',
    'verify:released',
  ]);
  // The recovery path verifies again after the release it reads back, without restarting.
  events.length = 0;
  expect((await startTenantBackupSnapshotBoundary(input)).state).toBe('released');
  expect(events).toEqual(['verify:released', 'verify:released']);
});

it('coordinator holds nothing when a schema changed before admission', async () => {
  let starts = 0;
  const input = {
    identity: receiptIdentity,
    admission,
    receipts: new TenantBackupBoundaryReceipts(adapter),
    signal: new AbortController().signal,
    now: () => 101,
    async assertReady() {},
    participants: participants.map((participant, index) => ({
      ...participant,
      async start() {
        starts++;
      },
      async verifySchema() {
        if (index === 1) throw new Error('backup_schema_changed_during_boundary');
      },
    })),
  };
  await expect(startTenantBackupSnapshotBoundary(input)).rejects.toThrow(
    'backup_snapshot_boundary_failed:backup_schema_changed_during_boundary'
  );
  expect(starts).toBe(0);
  expect(db.prepare('SELECT count(*) n FROM tenant_backup_mutation_boundaries').get()?.n).toBe(0);
  expect(await admission.acquire('a', 'after-failure', 102)).toBe(true);
});

it('coordinator fails closed when a schema change is kept across the hold, also on recovery', async () => {
  let changed = false;
  const input = {
    identity: receiptIdentity,
    admission,
    receipts: new TenantBackupBoundaryReceipts(adapter),
    signal: new AbortController().signal,
    now: () => 101,
    async assertReady() {},
    participants: participants.map((participant) => ({
      ...participant,
      async start() {
        changed = true;
      },
      async verifySchema() {
        if (changed) throw new Error('backup_schema_changed_during_boundary');
      },
    })),
  };
  await expect(startTenantBackupSnapshotBoundary(input)).rejects.toThrow(
    'backup_snapshot_boundary_failed:backup_schema_changed_during_boundary'
  );
  // The failure comes after release: abort leaves the released boundary untouched.
  expect(
    db.prepare("SELECT state FROM tenant_backup_mutation_boundaries WHERE id='boundary'").get()
      ?.state
  ).toBe('released');
  await expect(startTenantBackupSnapshotBoundary(input)).rejects.toThrow(
    'backup_schema_changed_during_boundary'
  );
});

it.each(['plan', 'hold', 'acknowledge', 'release'])(
  'rejects delayed %s at SQL execution time even when the bound RPC timestamp is still valid',
  async (action) => {
    let databaseNow = 100;
    db.function('julianday', (_value: SQLInputValue) => 2440587.5 + databaseNow / 86400000);
    const timedAdmission = new TenantBackupMutationAdmission(adapter, 'legacy', true);
    const receipts = new TenantBackupBoundaryReceipts(adapter, true);
    const identity = {
      environmentId: 'legacy',
      tenantId: 'a',
      boundaryId: boundary.id,
      operationId: boundary.operationId,
      inventoryDigest: boundary.inventoryDigest,
    };
    const participant = { resourceId: 'core', snapshotId: 'snapshot' };
    expect(await timedAdmission.begin(boundary)).not.toBeNull();
    if (action !== 'plan') expect(await receipts.plan(identity, [participant], 100)).toBe(true);
    if (action === 'acknowledge' || action === 'release')
      expect(await timedAdmission.hold('a', boundary.id, 100)).not.toBeNull();
    if (action === 'release')
      expect(await receipts.acknowledge(identity, participant, 100)).toBe(true);
    databaseNow = 60101;
    if (action === 'plan') expect(await receipts.plan(identity, [participant], 100)).toBe(false);
    if (action === 'hold') expect(await timedAdmission.hold('a', boundary.id, 100)).toBeNull();
    if (action === 'acknowledge')
      expect(await receipts.acknowledge(identity, participant, 100)).toBe(false);
    if (action === 'release') expect(await receipts.release(identity, 100)).toBeNull();
    await expect(receipts.assertHeld(identity, 100)).rejects.toThrow('not_held');
    expect(await receipts.readReleased(identity, [participant], 60200)).toBeNull();
  }
);

it('records the database release time and recovers the immutable receipt after expiry', async () => {
  let databaseNow = 100;
  db.function('julianday', (_value: SQLInputValue) => 2440587.5 + databaseNow / 86400000);
  const timedAdmission = new TenantBackupMutationAdmission(adapter, 'legacy', true);
  const receipts = new TenantBackupBoundaryReceipts(adapter, true);
  const identity = {
    environmentId: 'legacy',
    tenantId: 'a',
    boundaryId: boundary.id,
    operationId: boundary.operationId,
    inventoryDigest: boundary.inventoryDigest,
  };
  const participant = { resourceId: 'core', snapshotId: 'snapshot' };
  await timedAdmission.begin(boundary);
  await receipts.plan(identity, [participant], 100);
  await timedAdmission.hold('a', boundary.id, 100);
  databaseNow = 150;
  expect(await receipts.acknowledge(identity, participant, 100)).toBe(true);
  databaseNow = 200;
  expect((await receipts.release(identity, 100))?.released_at).toBe(200);
  databaseNow = 70000;
  expect((await receipts.readReleased(identity, [participant], 100))?.released_at).toBe(200);
});

it('persists completion before a delayed acquire so an aborted writer cannot resurrect an active permit', async () => {
  await admission.complete('a', 'delayed', 100);
  expect(await admission.acquire('a', 'delayed', 101)).toBe(false);
  expect(
    db.prepare('SELECT completed_at FROM tenant_backup_mutation_permits WHERE id=?').get('delayed')
      ?.completed_at
  ).toBe(100);
  await admission.complete('a', 'delayed', 102);
  expect(await admission.acquire('a', 'delayed', 103)).toBe(false);
});
