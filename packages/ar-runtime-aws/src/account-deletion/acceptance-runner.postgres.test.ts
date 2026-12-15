// The deletion runner's acceptance (spec §3) and recollect (§4 R) on a real PostgreSQL with the
// core migration stream and separate connections. The acceptance is the runner's own
// (`runAccountDeletion` over a PostgresAdapter: the lifecycle service's CAS with the runner's
// casPredicate, then statements 2–6, one transaction); the concurrent writer holds a row lock on a
// second connection so the interleaving is exact.
//   (i)   a creation lease committed after statement 1's snapshot: statement 5 waits on the
//         leased outbox row, statement 6 then sees the lease and matches nothing, the batch rolls
//         back, and the retry refuses with `creation_in_flight`;
//   (ii)  a legal hold committed while statement 1 waits on the account row: the CAS re-reads the
//         row, matches nothing, and the retry refuses with `held`;
//   (iii) a keepExistingLifecycle runtime write waiting behind the acceptance: after the commit its
//         lifecycle guard matches nothing; the account stays `deleting` with its plan;
//   (x)   two connections persisting the same removal set (and one with an extra member) at once:
//         the content-addressed rows converge, each read back byte-equal, no error.
// Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
  CanonicalIdentityRepository,
  PostgresAdapter,
  accountDeletionId,
  adoptCoreLifecycle,
  createLookupBlindIndexes,
  createMemoryAccountLifecycleAuditStore,
  systemLifecycleAuditActor,
  type AccountAuthenticationSnapshot,
  type AccountAuthStateFollower,
  type AccountDirectoryPublication,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { runAccountDeletion } from '../../../ar-management/src/account-deletion-runner';
import {
  acceptPublication,
  persistAccountRemovalSet,
} from '../../../ar-management/src/account-deletion-removal-set';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TENANT = 'default';
const KEYS = [{ generation: 1, secret: '0123456789abcdef0123456789abcdef' }];
const NOW_MS = 1_800_000_000_000;
const ROUTE = {
  schemaVersion: 1,
  accountRouteGeneration: 1,
  residencyPolicyId: 'default-policy',
  targets: [
    {
      dataRole: 'tenant_core/users' as const,
      residencyPartition: 'default',
      shardId: 'users-1',
      bindingRef: 'TDB_USERS_1',
      requiredBindingRouteGeneration: 1,
    },
    {
      dataRole: 'tenant_pii' as const,
      residencyPartition: 'default',
      shardId: 'pii-1',
      bindingRef: 'TDB_PII_1',
      requiredBindingRouteGeneration: 1,
    },
  ],
};

/** A store the acceptance never reaches; a later step that does stops the run here. */
const unreachable = new Proxy({} as DatabaseAdapter, {
  // Not a thenable; every method throws at the call (`getType()` included, which is synchronous).
  get: (_target, property) =>
    property === 'then'
      ? undefined
      : () => {
          throw new Error('store_not_under_test');
        },
});

function follower(): AccountAuthStateFollower {
  let state: AccountAuthenticationSnapshot = {
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: null,
    lifecycleVersionMs: null,
    lifecycleOperationId: null,
  };
  return {
    async adopt(input) {
      const next = adoptCoreLifecycle(state, input);
      if (next) state = next;
      return { state, endedSessionIds: [] };
    },
  };
}

(databaseUrl ? describe : describe.skip)('Deletion runner acceptance on PostgreSQL', () => {
  const name = `aws_deletion_runner_${randomUUID().replaceAll('-', '')}`;
  let admin: Client;
  let created = false;
  let holder: Client;
  let runner: PostgresAdapter;
  let other: PostgresAdapter;

  function dbUrl(): string {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${name}`;
    return url.toString();
  }

  async function untilBlocked(count = 1): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const { rows } = await admin.query<{ n: string }>(
        `SELECT CAST(COUNT(*) AS TEXT) AS n FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [name]
      );
      if (Number(rows[0].n) >= count) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('the other connection never waited on a row lock');
  }

  async function seedAccount(userId: string, publication: 'active' | 'pending') {
    const accountId = `account:${userId}`;
    await holder.query(
      `INSERT INTO identity_accounts (id, tenant_id, user_id, account_type, lifecycle_state,
         registration_state, directory_publication_state, account_route_generation,
         custom_fields_json, created_at, updated_at)
       VALUES ($1, $2, $3, 'user', 'active', 'registered', $4, 1, '{}', 1, 1)`,
      [accountId, TENANT, userId, publication]
    );
    const created: AccountDirectoryPublication = {
      operationId: `account-create-${userId}`,
      tenantId: TENANT,
      accountId,
      idempotencyKey: `account-create:${'c'.repeat(64)}`,
      routeProjection: ROUTE,
      indexes: await createLookupBlindIndexes('account_id', accountId, KEYS),
    };
    await holder.query(
      `INSERT INTO core_event_outbox (
         id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
         route_generation, route_schema_version, hmac_key_generation, payload_json, status,
         attempt_count, created_at, updated_at
       ) VALUES ($1, $2, 'account_routing', 'account.routing', 'account_created', 'account', $3,
                 1, 1, 1, $4, $5, 0, 1, 1)`,
      [
        `account-routing:${userId}`,
        TENANT,
        accountId,
        JSON.stringify(created),
        publication === 'active' ? 'succeeded' : 'prepared',
      ]
    );
  }

  const accept = (userId: string) =>
    runAccountDeletion(
      {
        stores: { core: runner, pii: unreachable, admin: unreachable, metadata: unreachable },
        authState: follower(),
        auditStore: createMemoryAccountLifecycleAuditStore(),
        readKeys: async () => KEYS,
        endSessions: async () => undefined,
        sessionsEnded: async () => undefined,
        eraseIdentifierValues: async () => undefined,
        attemptImmediate: async () => undefined,
        tenantRetentionDays: async () => 30,
        systemActor: systemLifecycleAuditActor('test'),
        now: () => NOW_MS,
      },
      {
        tenantId: TENANT,
        userId,
        request: {
          kind: 'delete',
          source: 'admin_user_delete',
          deletedBy: 'admin-1',
          reason: 'user_request',
          tombstone: { emailIndex: null, retentionDays: 30, metadata: {} },
          actor: systemLifecycleAuditActor('test-admin'),
          requestedVersionMs: NOW_MS,
          newRequest: true,
        },
      }
    ).then(
      (result) => ({ result, error: null as unknown }),
      (error: unknown) => ({ result: null, error })
    );

  async function account(userId: string) {
    const { rows } = await holder.query<{
      lifecycle_state: string;
      directory_publication_state: string;
      metadata_json: string | null;
    }>(
      `SELECT lifecycle_state, directory_publication_state, metadata_json FROM identity_accounts
        WHERE tenant_id = $1 AND user_id = $2`,
      [TENANT, userId]
    );
    return rows[0];
  }

  async function deletionRows(userId: string) {
    const { rows } = await holder.query<{ id: string; payload_json: string }>(
      `SELECT id, payload_json FROM core_event_outbox
        WHERE tenant_id = $1 AND subject_id = $2 AND event_type = 'account_deleted' ORDER BY id`,
      [TENANT, `account:${userId}`]
    );
    return rows;
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    holder = new Client({ connectionString: dbUrl() });
    await holder.connect();
    const directory = new URL('../../../../migrations/core/postgresql/', import.meta.url);
    for (const file of freshInstallMigrationFiles(await readdir(directory))) {
      await holder.query('SET search_path TO public');
      await holder.query(
        renderPortableMigrationSql(await readFile(new URL(file, directory), 'utf8'), 'postgres')
      );
    }
    await holder.query('SET search_path TO public');
    await holder.query(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
       VALUES ($1, 'code-default', 'key-default', 'Default', 1, 1) ON CONFLICT (id) DO NOTHING`,
      [TENANT]
    );
    runner = new PostgresAdapter({ connectionString: dbUrl(), partition: 'core' });
    other = new PostgresAdapter({ connectionString: dbUrl(), partition: 'core' });
  });

  afterAll(async () => {
    await runner?.close();
    await other?.close();
    await holder?.end().catch(() => undefined);
    if (created) await dropTestDatabase(admin, name);
    await admin?.end().catch(() => undefined);
  });

  it('(i) a lease committed after statement 1: statement 6 matches nothing, the retry refuses', async () => {
    await seedAccount('user-i', 'pending');
    await holder.query('BEGIN');
    try {
      // The directory leases the creation row; uncommitted, so the acceptance's precondition and
      // statement 1 still see it prepared.
      await holder.query(
        `UPDATE core_event_outbox SET status = 'leased', lease_owner = 'directory-1',
                lease_expires_at = $1
          WHERE tenant_id = $2 AND id = 'account-routing:user-i'`,
        [Math.floor(NOW_MS / 1000) + 60, TENANT]
      );
      const pending = accept('user-i');
      // Statement 5 (block account_created) waits on the leased row.
      await untilBlocked();
      await holder.query('COMMIT');
      const { result, error } = await pending;
      expect(error).toBeNull();
      expect(result?.outcome).toBe('creation_in_flight');
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    expect(await account('user-i')).toMatchObject({
      lifecycle_state: 'active',
      directory_publication_state: 'pending',
    });
    expect(await deletionRows('user-i')).toEqual([]);
    const { rows } = await holder.query<{ status: string }>(
      `SELECT status FROM core_event_outbox WHERE id = 'account-routing:user-i'`
    );
    expect(rows[0].status).toBe('leased');
  });

  it('(ii) a hold committed while statement 1 waits: nothing is accepted, the retry refuses', async () => {
    await seedAccount('user-ii', 'active');
    await holder.query('BEGIN');
    try {
      await holder.query(
        `UPDATE identity_accounts SET legal_hold_state = 'active', legal_hold_active = 1,
                active_legal_hold_id = 'hold-1'
          WHERE tenant_id = $1 AND user_id = 'user-ii'`,
        [TENANT]
      );
      const pending = accept('user-ii');
      await untilBlocked();
      await holder.query('COMMIT');
      const { result, error } = await pending;
      expect(error).toBeNull();
      expect(result?.outcome).toBe('held');
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    expect((await account('user-ii')).lifecycle_state).toBe('active');
    expect(await deletionRows('user-ii')).toEqual([]);
  });

  it('(iii) a keepExistingLifecycle runtime write behind the acceptance writes nothing', async () => {
    await seedAccount('user-iii', 'active');
    const accountId = 'account:user-iii';
    const deletionId = await accountDeletionId(TENANT, accountId);
    // Hold the accept row's id so the acceptance stops at statement 4, its row lock taken.
    await holder.query('BEGIN');
    let written: Promise<unknown> = Promise.resolve(null);
    const started: { acceptance: ReturnType<typeof accept> | null } = { acceptance: null };
    try {
      await holder.query(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES ($1, $2, 'account_routing', 'account.routing', 'account_deleted', 'account', $3,
                   1, 1, 1, '{}', 'prepared', 0, 1, 1)`,
        [`account-routing-removal:${deletionId}:accept`, TENANT, accountId]
      );
      started.acceptance = accept('user-iii');
      await untilBlocked(1);
      // The runtime profile write (lifecycle kept) waits on the account row the acceptance locked.
      written = new CanonicalIdentityRepository(other, TENANT)
        .updateAccountRuntimeFields(accountId, { displayLabel: 'Renamed', externalId: 'ext-1' })
        .catch((error: unknown) => error as Error);
      await untilBlocked(2);
      await holder.query('ROLLBACK');
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    if (started.acceptance === null) throw new Error('acceptance_not_started');
    const { error } = await started.acceptance;
    // Accepted; the run then stops at the first step that needs a store not under test.
    expect(String((error as Error | null)?.message)).toContain('store_not_under_test');
    expect(await written).toBe(false);
    const row = await account('user-iii');
    expect(row.lifecycle_state).toBe('deleting');
    expect(
      (JSON.parse(row.metadata_json ?? '{}') as { lifecycle_deletion_plan?: unknown })
        .lifecycle_deletion_plan
    ).toMatchObject({
      kind: 'delete',
    });
    const { rows } = await holder.query<{ external_id: string | null }>(
      `SELECT external_id FROM identity_accounts WHERE id = $1`,
      [accountId]
    );
    expect(rows[0].external_id).toBeNull();
  });

  it('(x) two connections persist the same removal set at once and converge', async () => {
    await seedAccount('user-x', 'active');
    const accountId = 'account:user-x';
    const deletionId = await accountDeletionId(TENANT, accountId);
    const accountIndexes = await createLookupBlindIndexes('account_id', accountId, KEYS);
    // The account accepted: deleting, with its accept row.
    const acceptRow = await acceptPublication(
      { tenantId: TENANT, userId: 'user-x', accountId, deletionId },
      ROUTE,
      accountIndexes
    );
    await holder.query(`UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE id = $1`, [
      accountId,
    ]);
    await holder.query(
      `INSERT INTO core_event_outbox (
         id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
         route_generation, route_schema_version, hmac_key_generation, payload_json, status,
         attempt_count, created_at, updated_at
       ) VALUES ($1, $2, 'account_routing', 'account.routing', 'account_deleted', 'account', $3,
                 1, 1, 1, $4, 'prepared', 0, 1, 1)`,
      [`account-routing-removal:${deletionId}:accept`, TENANT, accountId, JSON.stringify(acceptRow)]
    );
    const email = await createLookupBlindIndexes('email_exact', 'a@example.com', KEYS);
    const link = await createLookupBlindIndexes(
      'external_subject',
      { issuer: 'https://idp.example.com', subject: 'a' },
      KEYS
    );
    const rows = { tenantId: TENANT, userId: 'user-x', accountId, deletionId };
    const persist = (adapter: DatabaseAdapter, members: typeof email) =>
      persistAccountRemovalSet(adapter, {
        rows,
        routeProjection: ROUTE,
        set: { accountIndexes, members },
        nowSeconds: 100,
      });
    const [first, second] = await Promise.all([
      persist(runner, [...email, ...link]),
      persist(other, [...email]),
    ]);
    expect(second.map((row) => row.operationId)).toEqual(
      first
        .filter((row) => second.some((s) => s.operationId === row.operationId))
        .map((row) => row.operationId)
    );
    const stored = await deletionRows('user-x');
    expect(stored).toHaveLength(1 + first.length);
    for (const publication of first) {
      const row = stored.find(
        (candidate) => candidate.payload_json === JSON.stringify(publication)
      );
      expect(row?.id).toBe(`account-routing-removal:${publication.operationId}`);
    }
  });
});
