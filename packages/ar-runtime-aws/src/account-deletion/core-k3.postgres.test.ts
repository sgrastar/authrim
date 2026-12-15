// K3 on a real PostgreSQL with the core migration stream and two connections: a row-creating
// writer's lock (S0, an UPDATE of the subject's `identity_accounts` row that changes no column)
// and the deletion's acceptance (`lifecycle_state` → `deleting`) serialise on that row.
//   (viii) passkey create;
//   (xii)  the custom-fields bulk rewrite (CAS on the value read and on a live account);
//   (xiv)  role assignment (JIT) and group membership vs acceptance, both orders, plus an absent
//          subject;
//   (xvii) the H7 bulk expiry: a membership added after the listing whose subject is accepted
//          while the batch runs gets no evaluation row.
// Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import {
  assignScopedRoleToUser,
  deleteStoredCustomClaimData,
  expireDynamicGroupMemberships,
  PasskeyRepository,
  PostgresAdapter,
  SubjectRemovedError,
  upsertGroupMembership,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TENANT = 'default';

/** The acceptance's effect on the Core row that K3 serialises with. */
const ACCEPT_SQL = `UPDATE identity_accounts SET lifecycle_state = 'deleting', updated_at = $3
  WHERE tenant_id = $1 AND user_id = $2 AND lifecycle_state NOT IN ('deleting', 'deleted')`;

(databaseUrl ? describe : describe.skip)('K3 Core-row lock vs acceptance on PostgreSQL', () => {
  const name = `aws_core_k3_${randomUUID().replaceAll('-', '')}`;
  let admin: Client;
  let created = false;
  let holder: Client;
  let writer: PostgresAdapter;

  function dbUrl(): string {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${name}`;
    return url.toString();
  }

  async function seedAccount(userId: string, customFieldsJson: string | null = null) {
    await holder.query(
      `INSERT INTO identity_accounts (id, tenant_id, user_id, account_type, lifecycle_state,
         registration_state, directory_publication_state, custom_fields_json, created_at, updated_at)
       VALUES ($1, $2, $3, 'user', 'active', 'registered', 'active', $4, 1, 1)`,
      [`account:${userId}`, TENANT, userId, customFieldsJson ?? '{}']
    );
  }

  async function count(sql: string, params: unknown[]): Promise<number> {
    const { rows } = await holder.query<{ n: string }>(sql, params);
    return Number(rows[0].n);
  }
  const rowsOf = async (table: string, column: string, userId: string) =>
    count(
      `SELECT CAST(COUNT(*) AS TEXT) AS n FROM ${table} WHERE tenant_id = $1 AND ${column} = $2`,
      [TENANT, userId]
    );
  const lifecycle = async (userId: string) =>
    (
      await holder.query<{ lifecycle_state: string }>(
        'SELECT lifecycle_state FROM identity_accounts WHERE tenant_id = $1 AND user_id = $2',
        [TENANT, userId]
      )
    ).rows[0]?.lifecycle_state;

  /** Waits until the other connection is blocked on a lock in this database. */
  async function untilBlocked(): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const { rows } = await admin.query<{ n: string }>(
        `SELECT CAST(COUNT(*) AS TEXT) AS n FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [name]
      );
      if (Number(rows[0].n) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('the second connection never waited on the Core row lock');
  }

  /** Acceptance holds the Core row first; `write` waits behind it, then runs after the commit. */
  async function acceptanceFirst(userId: string, write: () => Promise<unknown>) {
    await holder.query('BEGIN');
    try {
      await holder.query(ACCEPT_SQL, [TENANT, userId, 2]);
      const pending = write().then(
        (value) => ({ value }),
        (error: unknown) => ({ error })
      );
      await untilBlocked();
      await holder.query('COMMIT');
      return await pending;
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
  }

  /** The writer holds the Core row first (its S0 uncommitted); acceptance waits behind it. */
  async function writerFirst(userId: string, statements: (userId: string) => Promise<void>) {
    await holder.query('BEGIN');
    try {
      await holder.query(
        `UPDATE identity_accounts SET updated_at = updated_at WHERE tenant_id = $1 AND user_id = $2
          AND lifecycle_state NOT IN ('deleting', 'deleted')`,
        [TENANT, userId]
      );
      await statements(userId);
      const accept = writer.execute(ACCEPT_SQL.replace(/\$\d+/gu, '?'), [2, TENANT, userId]);
      await untilBlocked();
      await holder.query('COMMIT');
      return await accept;
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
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
    await holder.query(
      `INSERT INTO roles (id, tenant_id, name, permissions_json, created_at)
       VALUES ('reader', $1, 'Reader', '["reports:read"]', 1)`,
      [TENANT]
    );
    await holder.query(
      `INSERT INTO "groups" (id, tenant_id, group_key, display_name, created_at, updated_at)
       VALUES ('team', $1, 'team', 'Team', 1, 1), ('japan', $1, 'japan', 'Japan', 1, 1)`,
      [TENANT]
    );
    writer = new PostgresAdapter({ connectionString: dbUrl(), partition: 'core' });
  });

  afterAll(async () => {
    await writer?.close();
    await holder?.end();
    if (created) await dropTestDatabase(admin, name);
    await admin?.end();
  });

  const createPasskey = (userId: string) =>
    new PasskeyRepository(writer, TENANT).create({
      user_id: userId,
      credential_id: `cred-${userId}-${randomUUID()}`,
      public_key: 'pk',
      counter: 0,
    });

  it('(viii) refuses a passkey that waits behind the acceptance, writing nothing', async () => {
    await seedAccount('user-viii');
    const outcome = await acceptanceFirst('user-viii', () => createPasskey('user-viii'));
    expect(outcome).toEqual({ error: expect.any(SubjectRemovedError) as unknown });
    expect(await rowsOf('passkeys', 'user_id', 'user-viii')).toBe(0);
    expect(await lifecycle('user-viii')).toBe('deleting');
  });

  it('(viii) a passkey that holds the row first commits before the acceptance', async () => {
    await seedAccount('user-viii-b');
    await writerFirst('user-viii-b', async (userId) => {
      await holder.query(
        `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, public_key, counter, created_at)
         SELECT $1, $2, $3, $4, 'pk', 0, 1 WHERE EXISTS (SELECT 1 FROM identity_accounts
           WHERE tenant_id = $2 AND user_id = $3 AND lifecycle_state NOT IN ('deleting', 'deleted'))`,
        [randomUUID(), TENANT, userId, `cred-${randomUUID()}`]
      );
    });
    // Committed before the acceptance: the post-finalize DELETE removes it.
    expect(await rowsOf('passkeys', 'user_id', 'user-viii-b')).toBe(1);
    expect(await lifecycle('user-viii-b')).toBe('deleting');
  });

  it('(xii) the custom-fields bulk rewrite leaves an account accepted meanwhile as it is', async () => {
    const fields = JSON.stringify({ department: { value: 'Sales', type: 'string' } });
    await seedAccount('user-xii', fields);
    const outcome = await acceptanceFirst('user-xii', () =>
      deleteStoredCustomClaimData({
        db: writer,
        tenantId: TENANT,
        fieldKey: 'department',
        isPii: false,
      })
    );
    expect(outcome).toEqual({
      value: expect.objectContaining({ affectedUsers: 0, failedUsers: 0 }) as unknown,
    });
    const { rows } = await holder.query<{ custom_fields_json: string }>(
      'SELECT custom_fields_json FROM identity_accounts WHERE tenant_id = $1 AND user_id = $2',
      [TENANT, 'user-xii']
    );
    expect(rows[0].custom_fields_json).toBe(fields);
  });

  it('(xiv) refuses a JIT role and a membership that wait behind the acceptance', async () => {
    await seedAccount('user-xiv-a');
    const role = await acceptanceFirst('user-xiv-a', () =>
      assignScopedRoleToUser(
        { metadata: writer, account: writer },
        'user-xiv-a',
        'reader',
        'global',
        '',
        TENANT
      )
    );
    expect(role).toEqual({ error: expect.any(SubjectRemovedError) as unknown });
    expect(await rowsOf('role_assignments', 'subject_id', 'user-xiv-a')).toBe(0);

    await seedAccount('user-xiv-b');
    const membership = await acceptanceFirst('user-xiv-b', () =>
      upsertGroupMembership({ metadata: writer, account: writer }, TENANT, 'user-xiv-b', {
        groupId: 'team',
        source: 'manual',
      })
    );
    expect(membership).toEqual({ error: expect.any(SubjectRemovedError) as unknown });
    expect(await rowsOf('group_memberships', 'subject_id', 'user-xiv-b')).toBe(0);
    expect(
      await count(
        `SELECT CAST(COUNT(*) AS TEXT) AS n FROM dynamic_group_evaluations
          WHERE tenant_id = $1 AND eval_kind = 'user_evaluation' AND user_id = $2`,
        [TENANT, 'user-xiv-b']
      )
    ).toBe(0);
  });

  it('(xiv) a role assignment that holds the row first commits before the acceptance', async () => {
    await seedAccount('user-xiv-c');
    await writerFirst('user-xiv-c', async (userId) => {
      await holder.query(
        `INSERT INTO role_assignments (id, tenant_id, subject_id, role_id, scope_type, scope_target,
           created_at, updated_at)
         SELECT $1, $2, $3, 'reader', 'global', '', 1, 1 WHERE EXISTS (SELECT 1 FROM identity_accounts
           WHERE tenant_id = $2 AND user_id = $3 AND lifecycle_state NOT IN ('deleting', 'deleted'))`,
        [randomUUID(), TENANT, userId]
      );
    });
    expect(await rowsOf('role_assignments', 'subject_id', 'user-xiv-c')).toBe(1);
    expect(await lifecycle('user-xiv-c')).toBe('deleting');
  });

  it('(xiv) refuses an absent subject', async () => {
    await expect(
      assignScopedRoleToUser(
        { metadata: writer, account: writer },
        'user-absent',
        'reader',
        'global',
        '',
        TENANT
      )
    ).rejects.toBeInstanceOf(SubjectRemovedError);
    await expect(createPasskey('user-absent')).rejects.toBeInstanceOf(SubjectRemovedError);
    expect(await rowsOf('role_assignments', 'subject_id', 'user-absent')).toBe(0);
    expect(await rowsOf('passkeys', 'user_id', 'user-absent')).toBe(0);
  });

  it('(xvii) a subject added after the listing and accepted meanwhile gets no evaluation row', async () => {
    const addMembership = (subject: string) =>
      holder.query(
        `INSERT INTO group_memberships (id, tenant_id, group_id, subject_id, assignment_source,
           source_ref, stale_after, created_at, updated_at)
         VALUES ($1, $2, 'japan', $3, 'dynamic', 'r', 9999999999, 1, 1)`,
        [`m-${subject}`, TENANT, subject]
      );
    await seedAccount('early');
    await addMembership('early');
    let listings = 0;
    // After the first listing: 'late' joins, and its acceptance runs (uncommitted, holding its
    // row) while the first batch writes; it commits before the second listing.
    const account = {
      ...writer,
      getType: () => writer.getType(),
      batch: writer.batch.bind(writer),
      execute: writer.execute.bind(writer),
      queryOne: writer.queryOne.bind(writer),
      query: async (sql: string, params?: unknown[], options?: never) => {
        if (/SELECT DISTINCT subject_id FROM group_memberships/u.test(sql)) {
          listings += 1;
          if (listings === 2) await holder.query('COMMIT');
        }
        const rows = await writer.query(sql, params, options);
        if (/SELECT DISTINCT subject_id FROM group_memberships/u.test(sql) && listings === 1) {
          await seedAccount('late');
          await addMembership('late');
          await holder.query('BEGIN');
          await holder.query(ACCEPT_SQL, [TENANT, 'late', 2]);
        }
        return rows;
      },
    } as unknown as DatabaseAdapter;

    const subjects = await expireDynamicGroupMemberships(account, TENANT, 'japan');

    expect(subjects.sort()).toEqual(['early', 'late']);
    const pending = async (subject: string) =>
      count(
        `SELECT CAST(COUNT(*) AS TEXT) AS n FROM dynamic_group_evaluations
          WHERE tenant_id = $1 AND eval_kind = 'user_evaluation' AND eval_key = $2`,
        [TENANT, subject]
      );
    expect(await pending('early')).toBe(1);
    expect(await pending('late')).toBe(0);
    expect(await lifecycle('late')).toBe('deleting');
  });
});
