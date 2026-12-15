/**
 * The restore stage `reassert_deletions` (account deletion spec §4 "Restore", §8 tests): a deleted
 * or deleting account restored into an empty target has its deletion record (state, op id, plan)
 * but not its routing bookkeeping, and its PII/Admin snapshots may be older than Core. The stage
 * re-runs every restored deletion through `runAccountDeletion({ mode: 'reassert' })` before the
 * target takes traffic.
 *
 * Each logical case exports the source's users datasets through the installed Phase 8 plan
 * (snapshot capture and page query, row codec) and inserts them into a fresh target, then runs the
 * stage's page function over the target's explicit stores. Source and target share the keys, so
 * no row transform is applied.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { plannedInstalledSqliteDatasetSources } from '@authrim/ar-lib-core/services/tenant-portability/installed-sqlite-datasets';
import type { PlannedInstalledSqliteDataset } from '@authrim/ar-lib-core/services/tenant-portability/installed-sqlite-datasets';
import { selectInstalledSqliteDatasets } from '@authrim/ar-lib-core/services/tenant-portability/installed-sqlite-datasets';
import { PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from '@authrim/ar-lib-core/services/tenant-portability/phase8-sqlite-modules';
import { sqliteSnapshotRowInsert } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-row-codec';
import {
  SQLITE_SNAPSHOT_SCHEMA,
  sqliteSnapshotPageQuery,
  sqliteSnapshotTriggers,
} from '@authrim/ar-lib-core/services/tenant-portability/sqlite-snapshot';
import { sqliteSnapshotStartStatement } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-capture-plan';
import {
  accountDeletionAcceptRowId,
  accountDeletionId,
} from '@authrim/ar-lib-core/services/account-lifecycle/deletion-plan';
import { systemLifecycleAuditActor, type Env } from '@authrim/ar-lib-core';
import type { SQLInputValue, SQLiteDatabase } from './test-sqlite';
import { planPhase8InstalledSqliteResources } from '../tenant-backup-phase8-plan-loader';
import { runAccountDeletion } from '../account-deletion-runner';
import { deleteAccount } from '../account-deletion';
import { tenantDisasterRecoveryLookupSourceSql } from '../tenant-disaster-recovery-lookup';
import {
  reassertAccountDeletionsPage,
  reassertRouteProjection,
  type AccountDeletionReassertTarget,
} from '../account-deletion-reassert';
import {
  deletionFixture,
  KEYS,
  rowSnapshot,
  ROUTE,
  TENANT,
  type DeletionFixture,
} from './helpers/account-deletion-fixture';

const usersOnly = {
  settings: false,
  users: true,
  admin: false,
  artifacts: false,
  logs: { audit: false, other: false, sensitive: false, period: 30 as const },
};
const SNAPSHOT = 'phase8-snapshot';

const opened: DeletionFixture[] = [];
afterEach(() => {
  for (const fixture of opened.splice(0)) fixture.close();
});

function fixture(): DeletionFixture {
  const created = deletionFixture();
  opened.push(created);
  return created;
}

type Family = 'core-users' | 'core-meta' | 'pii' | 'admin';
const FAMILY: Record<Family, 'core' | 'pii' | 'admin'> = {
  'core-users': 'core',
  'core-meta': 'core',
  pii: 'pii',
  admin: 'admin',
};

function databaseOf(source: DeletionFixture, resource: Family): SQLiteDatabase {
  if (resource === 'core-users') return source.core.db;
  if (resource === 'core-meta') return source.metadata.db;
  return source[resource].db;
}

function readAdapter(database: SQLiteDatabase) {
  const values = (params: unknown[]) => params.map((value) => value as SQLInputValue);
  return {
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      return database.prepare(sql).all(...values(params)) as T[];
    },
    async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
      return (database.prepare(sql).get(...values(params)) as T | undefined) ?? null;
    },
  };
}

/** The installed Phase 8 plan of the source's four databases, users datasets only. */
async function usersPlan(source: DeletionFixture): Promise<PlannedInstalledSqliteDataset[]> {
  const planned = await planPhase8InstalledSqliteResources(
    (Object.keys(FAMILY) as Family[]).map((resourceId) => ({
      resourceId,
      family: FAMILY[resourceId],
      database: readAdapter(databaseOf(source, resourceId)),
    })),
    new AbortController().signal
  );
  const selected = new Set(
    selectInstalledSqliteDatasets(PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS, usersOnly).map(
      ({ id }) => id
    )
  );
  return planned.filter(({ dataset }) => selected.has(dataset.id));
}

function entriesOf(planned: readonly PlannedInstalledSqliteDataset[], resource: Family) {
  return planned.filter((entry) =>
    plannedInstalledSqliteDatasetSources(entry).some(({ resourceId }) => resourceId === resource)
  );
}

/** T0 of one database's export: from here on the capture triggers keep the pre-images. */
function startSnapshot(
  source: DeletionFixture,
  planned: readonly PlannedInstalledSqliteDataset[],
  resource: Family
) {
  const database = databaseOf(source, resource);
  const captures = [
    ...new Map(
      entriesOf(planned, resource).map((entry) => [entry.capture.table, entry.capture])
    ).values(),
  ];
  database.exec(SQLITE_SNAPSHOT_SCHEMA);
  for (const capture of captures) database.exec(sqliteSnapshotTriggers(capture, 'json'));
  const start = sqliteSnapshotStartStatement(captures, SNAPSHOT, TENANT, 'source-key', 'json');
  expect(database.prepare(start.sql).run(...(start.params as SQLInputValue[])).changes).toBe(1);
}

/** Exports one database's snapshot and inserts it into the same database of the target. */
function restoreInto(
  source: DeletionFixture,
  target: DeletionFixture,
  planned: readonly PlannedInstalledSqliteDataset[],
  resource: Family
): string[] {
  const from = databaseOf(source, resource);
  const to = databaseOf(target, resource);
  const tables: string[] = [];
  to.exec('PRAGMA foreign_keys = OFF');
  try {
    for (const entry of entriesOf(planned, resource)) {
      const rows = from
        .prepare(sqliteSnapshotPageQuery(entry.capture, 'json', entry.partitions))
        .all(SNAPSHOT, TENANT, '', 5000) as Array<{ row_json: string | null }>;
      expect(rows.length).toBeLessThan(5000);
      for (const { row_json: rowJson } of rows) {
        if (rowJson === null) continue;
        const insert = sqliteSnapshotRowInsert(entry.table, entry.capture.columns, rowJson);
        // A tenant row the target was created with (the empty target's tenant) is kept.
        to.prepare(insert.sql.replace(/^INSERT INTO/u, 'INSERT OR REPLACE INTO')).run(
          ...(insert.params as SQLInputValue[])
        );
        tables.push(entry.table);
      }
    }
  } finally {
    to.exec('PRAGMA foreign_keys = ON');
  }
  return tables;
}

function targetOf(target: DeletionFixture): AccountDeletionReassertTarget {
  return {
    stores: {
      core: target.core.adapter,
      pii: target.pii.adapter,
      admin: target.admin.adapter,
      metadata: target.metadata.adapter,
    },
    residencyPolicyId: ROUTE.residencyPolicyId,
    targets: ROUTE.targets,
  };
}

async function reassertAll(
  target: DeletionFixture,
  options: { portsFor?: (userId: string) => ReturnType<DeletionFixture['ports']> } = {}
) {
  let cursor = { afterCreatedAt: 0, afterId: '' };
  let reasserted = 0;
  for (let page = 0; page < 10; page += 1) {
    const result = await reassertAccountDeletionsPage({
      tenantId: TENANT,
      target: targetOf(target),
      cursor,
      portsFor: options.portsFor ?? ((userId) => target.ports({}, userId)),
      limit: 2,
    });
    reasserted += result.reasserted;
    cursor = result.cursor;
    if (result.done) return reasserted;
  }
  throw new Error('test_reassert_did_not_finish');
}

const count = (database: SQLiteDatabase, sql: string, ...params: SQLInputValue[]) =>
  Number((database.prepare(sql).get(...params) as { count: number }).count);

function lifecycle(database: SQLiteDatabase, userId: string) {
  const row = database
    .prepare('SELECT lifecycle_state, metadata_json FROM identity_accounts WHERE id = ?')
    .get(`account:${userId}`) as { lifecycle_state: string; metadata_json: string | null };
  const metadata = JSON.parse(row.metadata_json ?? '{}') as { lifecycle_operation_id?: string };
  return {
    lifecycle_state: row.lifecycle_state,
    lifecycle_operation_id: metadata.lifecycle_operation_id ?? null,
  };
}

function personalRows(pii: SQLiteDatabase, userId: string) {
  const accountId = `account:${userId}`;
  return {
    linked: count(
      pii,
      'SELECT COUNT(*) AS count FROM linked_identities WHERE account_id = ?',
      accountId
    ),
    screens: count(
      pii,
      'SELECT COUNT(*) AS count FROM screen_responses WHERE account_id = ?',
      accountId
    ),
    claims: count(
      pii,
      `SELECT COUNT(*) AS count FROM account_pii_records
        WHERE account_id = ? AND (claims_json IS NOT NULL AND claims_json NOT IN ('{}', 'null'))`,
      accountId
    ),
  };
}

const routingRows = (core: SQLiteDatabase) =>
  count(
    core,
    "SELECT COUNT(*) AS count FROM core_event_outbox WHERE outbox_kind = 'account_routing'"
  );

async function deletedSource(
  options: { exportPiiBefore?: boolean; exportAdminBefore?: boolean } = {}
) {
  const source = fixture();
  await source.seedAccount('user-a');
  source.seedPersonalData('user-a');
  const planned = await usersPlan(source);
  if (options.exportPiiBefore) startSnapshot(source, planned, 'pii');
  if (options.exportAdminBefore) startSnapshot(source, planned, 'admin');
  const result = await runAccountDeletion(source.ports({}, 'user-a'), {
    tenantId: TENANT,
    userId: 'user-a',
    request: source.request(),
  });
  expect(result.outcome).toBe('accepted');
  expect(lifecycle(source.core.db, 'user-a').lifecycle_state).toBe('deleted');
  for (const resource of ['core-users', 'core-meta', 'pii', 'admin'] as const) {
    if (resource === 'pii' && options.exportPiiBefore) continue;
    if (resource === 'admin' && options.exportAdminBefore) continue;
    startSnapshot(source, planned, resource);
  }
  return { source, planned };
}

function restoreAll(
  source: DeletionFixture,
  planned: readonly PlannedInstalledSqliteDataset[]
): DeletionFixture {
  const target = fixture();
  for (const resource of ['core-users', 'core-meta', 'pii', 'admin'] as const)
    restoreInto(source, target, planned, resource);
  return target;
}

describe('restore-reasserts-deletions', () => {
  it('1. PII before erasure, Core after completion: re-erased, accept row rebuilt, one failing store stops the stage', async () => {
    const { source, planned } = await deletedSource({ exportPiiBefore: true });
    const target = restoreAll(source, planned);
    // The restored state: Core deleted, PII from before the erasure, no routing bookkeeping.
    expect(lifecycle(target.core.db, 'user-a').lifecycle_state).toBe('deleted');
    expect(personalRows(target.pii.db, 'user-a')).toEqual({ linked: 1, screens: 1, claims: 1 });
    expect(routingRows(target.core.db)).toBe(0);

    // The DR reprojection's PII-sourced stages would read the deleted account's restored e-mail
    // and external subject, and fail on its retired route: the reassert runs before them.
    const reprojectionSources = () => ({
      email: (
        target.pii.db
          .prepare(tenantDisasterRecoveryLookupSourceSql('email_exact'))
          .all(TENANT, 0, 0, '', 100) as Array<{ owner_id: string }>
      ).filter(({ owner_id: owner }) => owner === 'user-a').length,
      external: (
        target.pii.db
          .prepare(tenantDisasterRecoveryLookupSourceSql('external_pii'))
          .all(TENANT, 0, 0, '', 100) as Array<{ user_id: string }>
      ).filter(({ user_id: user }) => user === 'user-a').length,
    });
    expect(reprojectionSources()).toEqual({ email: 1, external: 1 });

    // A failing Admin store fails the page: the stage does not report done.
    await expect(
      reassertAll(target, {
        portsFor: (userId) =>
          target.ports(
            {
              eraseIdentifierValues: async () => {
                throw new Error('admin_target_unavailable');
              },
            },
            userId
          ),
      })
    ).rejects.toThrow('admin_target_unavailable');

    expect(await reassertAll(target)).toBe(1);
    expect(personalRows(target.pii.db, 'user-a')).toEqual({ linked: 0, screens: 0, claims: 0 });
    expect(reprojectionSources()).toEqual({ email: 0, external: 0 });
    const deletionId = await accountDeletionId(TENANT, 'account:user-a');
    expect(lifecycle(target.core.db, 'user-a')).toEqual({
      lifecycle_state: 'deleted',
      lifecycle_operation_id: `${deletionId}#deleted`,
    });
    // The accept row and the removal rows are rebuilt from the plan.
    const rebuilt = target.core.db
      .prepare(
        `SELECT id, event_type, status FROM core_event_outbox
          WHERE outbox_kind = 'account_routing' ORDER BY id`
      )
      .all() as Array<{ id: string; event_type: string; status: string }>;
    expect(rebuilt.map(({ id }) => id)).toContain(`account-routing-removal:${deletionId}:accept`);
    expect(rebuilt.length).toBeGreaterThan(1);
    for (const row of rebuilt) {
      expect(row.id.startsWith(`account-routing-removal:${deletionId}:`)).toBe(true);
      expect(row).toMatchObject({ event_type: 'account_deleted', status: 'prepared' });
    }
    // A second run converges (idempotent): nothing changes.
    const before = rowSnapshot(target.core.db);
    expect(await reassertAll(target)).toBe(1);
    expect(rowSnapshot(target.core.db).identity_accounts).toEqual(before.identity_accounts);
  }, 60_000);

  it('2. Admin before the ban, Core after deleted: the ban is created and no identifier is left', async () => {
    const { source, planned } = await deletedSource({ exportAdminBefore: true });
    const target = restoreAll(source, planned);
    const banned = () =>
      count(
        target.admin.db,
        `SELECT COUNT(*) AS count FROM admin_coordination_state
          WHERE namespace = 'account_identifier_write' AND state_key = 'user-a'`
      );
    expect(banned()).toBe(0);
    expect(
      count(
        target.admin.db,
        "SELECT COUNT(*) AS count FROM mapped_identifiers WHERE account_id = 'user-a'"
      )
    ).toBe(1);
    await reassertAll(target);
    expect(banned()).toBe(1);
    expect(
      count(
        target.admin.db,
        "SELECT COUNT(*) AS count FROM mapped_identifiers WHERE account_id = 'user-a'"
      )
    ).toBe(0);
  }, 60_000);

  it('3. deleting mid-saga: the stage finalizes and verifies, then recovery finishes it after activation', async () => {
    const source = fixture();
    await source.seedAccount('user-a');
    source.seedPersonalData('user-a');
    const planned = await usersPlan(source);
    // Accepted, then the run stops before the erasure.
    await expect(
      runAccountDeletion(
        source.ports(
          {
            eraseIdentifierValues: async () => {
              throw new Error('stopped_before_erasure');
            },
          },
          'user-a'
        ),
        { tenantId: TENANT, userId: 'user-a', request: source.request() }
      )
    ).rejects.toThrow('stopped_before_erasure');
    expect(lifecycle(source.core.db, 'user-a').lifecycle_state).toBe('deleting');
    for (const resource of ['core-users', 'core-meta', 'pii', 'admin'] as const)
      startSnapshot(source, planned, resource);
    const target = restoreAll(source, planned);
    expect(lifecycle(target.core.db, 'user-a').lifecycle_state).toBe('deleting');

    await reassertAll(target);
    const deletionId = await accountDeletionId(TENANT, 'account:user-a');
    expect(lifecycle(target.core.db, 'user-a')).toEqual({
      lifecycle_state: 'deleted',
      lifecycle_operation_id: `${deletionId}#deleted`,
    });
    expect(personalRows(target.pii.db, 'user-a')).toEqual({ linked: 0, screens: 0, claims: 0 });

    // After activation, recovery (a fresh cursor) adopts the prepared rows: state B.
    const recovered = await runAccountDeletion(target.ports({}, 'user-a'), {
      tenantId: TENANT,
      userId: 'user-a',
    });
    expect(recovered).toMatchObject({ state: 'B' });
  }, 60_000);

  it('4. legacy deleted without a plan: the derived plan, the same verifications', async () => {
    const source = fixture();
    await source.seedAccount('user-a');
    source.seedPersonalData('user-a');
    // A deletion recorded before plans existed: deleted, no plan key, no X op id.
    source.core.db
      .prepare(
        `UPDATE identity_accounts SET lifecycle_state = 'deleted', deleted_at = 100
          WHERE id = 'account:user-a'`
      )
      .run();
    const planned = await usersPlan(source);
    for (const resource of ['core-users', 'core-meta', 'pii', 'admin'] as const)
      startSnapshot(source, planned, resource);
    const target = restoreAll(source, planned);
    expect(await reassertAll(target)).toBe(1);
    expect(personalRows(target.pii.db, 'user-a')).toEqual({ linked: 0, screens: 0, claims: 0 });
    expect(lifecycle(target.core.db, 'user-a').lifecycle_state).toBe('deleted');

    // The reassert rebuilt the accept row and deferred mark_ready; the legacy `deleted` keeps its
    // own operation id and no legacy routing row survived the restore. The ordinary recovery run
    // (no request) adopts the deletion from the accept row and reaches mark_ready.
    const deletionId = await accountDeletionId(TENANT, 'account:user-a');
    const acceptStatus = () =>
      (
        target.core.db
          .prepare(`SELECT status FROM core_event_outbox WHERE id = ?`)
          .get(accountDeletionAcceptRowId(deletionId)) as { status: string } | undefined
      )?.status;
    expect(acceptStatus()).toBe('prepared');
    const recovered = await runAccountDeletion(target.ports({}, 'user-a'), {
      tenantId: TENANT,
      userId: 'user-a',
    });
    expect(recovered).toMatchObject({ outcome: 'accepted', state: 'D' });
    expect(recovered.executed).toContain('mark_ready');
    expect(acceptStatus()).not.toBe('prepared');
  }, 60_000);

  it('4b. legacy deleted, restored: a step failing after adoption answers accepted (handler 202)', async () => {
    const source = fixture();
    await source.seedAccount('user-a');
    source.seedPersonalData('user-a');
    source.core.db
      .prepare(
        `UPDATE identity_accounts SET lifecycle_state = 'deleted', deleted_at = 100
          WHERE id = 'account:user-a'`
      )
      .run();
    const planned = await usersPlan(source);
    for (const resource of ['core-users', 'core-meta', 'pii', 'admin'] as const)
      startSnapshot(source, planned, resource);
    const target = restoreAll(source, planned);
    expect(await reassertAll(target)).toBe(1);
    const deletionId = await accountDeletionId(TENANT, 'account:user-a');
    // Adopted through the rebuilt accept row only: the legacy operation id is not `X#deleted`.
    expect(lifecycle(target.core.db, 'user-a').lifecycle_operation_id).not.toBe(
      `${deletionId}#deleted`
    );

    // An administrator's delete of it: the run adopts, then a step fails after adoption.
    let failed = 0;
    const result = await deleteAccount({} as Env, {
      tenantId: TENANT,
      userId: 'user-a',
      core: target.core.adapter,
      pii: target.pii.adapter,
      kind: 'delete',
      source: 'admin_user_delete',
      email: null,
      tombstone: { deletedBy: 'admin-1', reason: 'user_request', metadata: {} },
      actor: systemLifecycleAuditActor('test-admin'),
      requestedAtMs: Date.now(),
      newRequest: true,
      ports: target.ports(
        {
          eraseIdentifierValues: async () => {
            failed += 1;
            throw new Error('admin_target_unavailable');
          },
        },
        'user-a'
      ),
    });
    expect(failed).toBe(1);
    expect(result).toMatchObject({ outcome: 'accepted', deletionId });
  }, 60_000);

  it('6. a pre-acceptance snapshot: the account is alive and the stage does nothing', async () => {
    const source = fixture();
    await source.seedAccount('user-a');
    source.seedPersonalData('user-a');
    const planned = await usersPlan(source);
    for (const resource of ['core-users', 'core-meta', 'pii', 'admin'] as const)
      startSnapshot(source, planned, resource);
    await runAccountDeletion(source.ports({}, 'user-a'), {
      tenantId: TENANT,
      userId: 'user-a',
      request: source.request(),
    });
    const target = restoreAll(source, planned);
    const before = {
      core: rowSnapshot(target.core.db),
      pii: rowSnapshot(target.pii.db),
      admin: rowSnapshot(target.admin.db),
    };
    expect(lifecycle(target.core.db, 'user-a').lifecycle_state).toBe('active');
    expect(await reassertAll(target)).toBe(0);
    expect({
      core: rowSnapshot(target.core.db),
      pii: rowSnapshot(target.pii.db),
      admin: rowSnapshot(target.admin.db),
    }).toEqual(before);
  }, 60_000);

  it('9. deleting restored before the retention tombstone: written from deleted_at; none once past', async () => {
    for (const past of [false, true]) {
      const source = fixture();
      await source.seedAccount('user-a');
      source.seedPersonalData('user-a');
      const planned = await usersPlan(source);
      // Accepted (one key read), then stopped at `recollect`, before `retention_tombstone`.
      let keyReads = 0;
      await expect(
        runAccountDeletion(
          source.ports(
            {
              readKeys: async () => {
                if (keyReads++ > 0) throw new Error('stopped_before_tombstone');
                return KEYS;
              },
            },
            'user-a'
          ),
          { tenantId: TENANT, userId: 'user-a', request: source.request() }
        )
      ).rejects.toThrow('stopped_before_tombstone');
      expect(lifecycle(source.core.db, 'user-a').lifecycle_state).toBe('deleting');
      for (const resource of ['core-users', 'core-meta', 'pii', 'admin'] as const)
        startSnapshot(source, planned, resource);
      const target = restoreAll(source, planned);
      const tombstones = () =>
        target.pii.db
          .prepare(
            `SELECT retention_until FROM pii_erasure_tombstones
              WHERE tenant_id = ? AND erasure_kind = 'tombstone'`
          )
          .all(TENANT) as Array<{ retention_until: number }>;
      expect(tombstones()).toEqual([]);
      if (past) target.now.ms += 31 * 24 * 60 * 60 * 1000;
      expect(await reassertAll(target)).toBe(1);
      const written = tombstones();
      if (past) {
        expect(written).toEqual([]);
      } else {
        expect(written).toHaveLength(1);
        const { deleted_at: deletedAt } = target.core.db
          .prepare('SELECT deleted_at FROM identity_accounts WHERE id = ?')
          .get('account:user-a') as { deleted_at: number };
        expect(Number(written[0].retention_until)).toBe(
          Number(deletedAt) + 30 * 24 * 60 * 60 * 1000
        );
      }
    }
  }, 120_000);

  it('10. physical restore of an older PII database with an unconsumed challenge: neutralised', async () => {
    const source = fixture();
    await source.seedAccount('user-a');
    source.seedPersonalData('user-a');
    // The PII database as it was before the deletion (a Time Travel copy, no holds).
    const olderPii = rowSnapshot(source.pii.db);
    await runAccountDeletion(source.ports({}, 'user-a'), {
      tenantId: TENANT,
      userId: 'user-a',
      request: source.request(),
    });
    source.pii.db.exec('PRAGMA foreign_keys = OFF');
    for (const [table, rows] of Object.entries(olderPii)) {
      source.pii.db.prepare(`DELETE FROM "${table}"`).run();
      for (const row of rows as Array<Record<string, SQLInputValue>>) {
        const columns = Object.keys(row);
        source.pii.db
          .prepare(
            `INSERT INTO "${table}" (${columns.map((column) => `"${column}"`).join(', ')})
             VALUES (${columns.map(() => '?').join(', ')})`
          )
          .run(...columns.map((column) => row[column]));
      }
    }
    source.pii.db.exec('PRAGMA foreign_keys = ON');
    const challenge = () =>
      source.pii.db
        .prepare('SELECT state FROM pii_identity_operations WHERE operation_id = ?')
        .get('challenge-user-a') as { state: string };
    expect(challenge().state).toBe('sent');
    expect(await reassertAll(source)).toBe(1);
    expect(challenge().state).not.toBe('sent');
    expect(personalRows(source.pii.db, 'user-a')).toEqual({ linked: 0, screens: 0, claims: 0 });
  }, 60_000);

  it('12. physical restore with the routing rows present: adopted byte for byte', async () => {
    const source = fixture();
    await source.seedAccount('user-a');
    source.seedPersonalData('user-a');
    await runAccountDeletion(source.ports({}, 'user-a'), {
      tenantId: TENANT,
      userId: 'user-a',
      request: source.request(),
    });
    const routing = () =>
      source.core.db
        .prepare(
          `SELECT * FROM core_event_outbox WHERE outbox_kind = 'account_routing'
            AND event_type <> 'account_created' ORDER BY id`
        )
        .all();
    const before = routing();
    expect(before.length).toBeGreaterThan(0);
    expect(await reassertAll(source)).toBe(1);
    expect(routing()).toEqual(before);
  }, 60_000);

  it('the stage reaches every restored deletion in pages and skips live accounts', async () => {
    const source = fixture();
    for (const userId of ['user-a', 'user-b', 'user-c']) await source.seedAccount(userId);
    source.seedPersonalData('user-b');
    for (const userId of ['user-a', 'user-c']) {
      await runAccountDeletion(source.ports({}, userId), {
        tenantId: TENANT,
        userId,
        request: source.request(),
      });
    }
    const planned = await usersPlan(source);
    for (const resource of ['core-users', 'core-meta', 'pii', 'admin'] as const)
      startSnapshot(source, planned, resource);
    const target = restoreAll(source, planned);
    expect(await reassertAll(target)).toBe(2);
    expect(lifecycle(target.core.db, 'user-b').lifecycle_state).toBe('active');
    expect(personalRows(target.pii.db, 'user-b')).toEqual({ linked: 1, screens: 1, claims: 1 });
  }, 60_000);

  it('the route of a reassert names the restore target set at the account route generation', () => {
    expect(reassertRouteProjection(targetOf(fixture()), '3')).toEqual({
      ...ROUTE,
      accountRouteGeneration: 3,
    });
  });
});

describe('restore code runs the deletion through the runner only', () => {
  const read = (file: string) =>
    readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), 'utf8');
  it.each([
    'account-deletion-reassert.ts',
    'tenant-disaster-recovery-reassert.ts',
    'tenant-backup-production-export.ts',
    'tenant-backup-import-dispatcher.ts',
    'tenant-backup-phase8-adapter.ts',
    'tenant-backup-production-restore-targets.ts',
  ])('%s imports no step function or step table', (file) => {
    const source = read(file);
    expect(source).not.toMatch(/deletion-steps/u);
    expect(source).not.toMatch(
      /\b(executeAccountDeletionSteps|ACCOUNT_DELETION_STEPS|STATE_STEPS|accountDeletionContract)\b/u
    );
  });
  it('the stage calls the runner in reassert mode', () => {
    expect(read('account-deletion-reassert.ts')).toMatch(
      /runAccountDeletion\([\s\S]*?mode: 'reassert'/u
    );
  });
});
