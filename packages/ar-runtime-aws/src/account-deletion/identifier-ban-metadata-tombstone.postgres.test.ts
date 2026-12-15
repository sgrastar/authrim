// K6 and K6m on a real PostgreSQL, two connections each:
//   (xv)  the Admin identifier write ban: an import that holds B_w makes B_d wait until it
//         committed, and the erasure after B_d sees its rows; B_d first refuses the import with
//         the CHECK error and nothing is committed; two imports naming the same two accounts in
//         opposite order (sorted keys) finish without a deadlock;
//   (xvi) the metadata tombstone against a DynamicGroupStore commit that holds the row: the
//         metadata and account schemas are separate databases.
// Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { Client } from 'pg';

vi.mock('../../../ar-lib-core/dist/services/log-iceberg-core-publication.js', () => ({
  prepareCoreLogPublication: vi.fn(async () => ({
    publicationId: 'pub-1',
    state: 'prepared',
    dispatch: async () => undefined,
    wrapBusinessBatch: (statements: unknown[]) => statements,
  })),
}));

import {
  accountIdentifierWriteBanStatement,
  accountIdentifierWriteGuard,
  BUILTIN_GROUP_FIELDS,
  DynamicGroupStore,
  PostgresAdapter,
  tombstoneDynamicGroupEvaluationStatement,
  writeIdentifierImportBatch,
} from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TENANT = 'tenant-a';

/** `?` placeholders as PostgreSQL's `$n`, in order. */
const numbered = (sql: string) => {
  let index = 0;
  return sql.replace(/\?/gu, () => `$${++index}`);
};

async function untilBlocked(admin: Client, name: string): Promise<void> {
  for (let attempt = 0; attempt < 200; attempt += 1) {
    const { rows } = await admin.query<{ n: string }>(
      `SELECT CAST(COUNT(*) AS TEXT) AS n FROM pg_stat_activity
        WHERE datname = $1 AND wait_event_type = 'Lock'`,
      [name]
    );
    if (Number(rows[0].n) > 0) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('the second connection never waited on the lock');
}

(databaseUrl ? describe : describe.skip)('K6 / K6m on PostgreSQL', () => {
  const suffix = randomUUID().replaceAll('-', '');
  const names = {
    admin: `aws_k6_admin_${suffix}`,
    metadata: `aws_k6m_meta_${suffix}`,
    account: `aws_k6m_account_${suffix}`,
  };
  let root: Client;
  const created: string[] = [];
  const holders: Record<keyof typeof names, Client> = {} as never;
  const adapters: Record<keyof typeof names, PostgresAdapter> = {} as never;
  let second: PostgresAdapter;

  const urlOf = (name: string) => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${name}`;
    return url.toString();
  };

  async function migrate(client: Client, family: 'admin' | 'core') {
    const directory = new URL(`../../../../migrations/${family}/postgresql/`, import.meta.url);
    for (const file of freshInstallMigrationFiles(await readdir(directory))) {
      await client.query('SET search_path TO public');
      await client.query(
        renderPortableMigrationSql(await readFile(new URL(file, directory), 'utf8'), 'postgres')
      );
    }
    await client.query('SET search_path TO public');
  }

  beforeAll(async () => {
    root = new Client({ connectionString: databaseUrl });
    await root.connect();
    for (const key of Object.keys(names) as Array<keyof typeof names>) {
      await root.query(`CREATE DATABASE "${names[key]}"`);
      created.push(names[key]);
      holders[key] = new Client({ connectionString: urlOf(names[key]) });
      await holders[key].connect();
      await migrate(holders[key], key === 'admin' ? 'admin' : 'core');
      adapters[key] = new PostgresAdapter({
        connectionString: urlOf(names[key]),
        partition: key === 'admin' ? 'admin' : 'core',
      });
    }
    second = new PostgresAdapter({ connectionString: urlOf(names.admin), partition: 'admin' });
    for (const key of ['metadata', 'account'] as const) {
      await holders[key].query(
        `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
         VALUES ($1, 'code-a', 'key-a', 'Tenant A', 1, 1) ON CONFLICT (id) DO NOTHING`,
        [TENANT]
      );
    }
  });

  afterAll(async () => {
    await second?.close();
    for (const key of Object.keys(names) as Array<keyof typeof names>) {
      await adapters[key]?.close();
      await holders[key]?.end();
    }
    for (const name of created) await dropTestDatabase(root, name);
    await root?.end();
  });

  const sourceRow = (accountId: string, value: string) => ({
    sql: `INSERT INTO mapped_identifiers (id, tenant_id, record_kind, scope_name, account_id, identifier_value, created_at, updated_at)
          VALUES (?, ?, 'source_value', 'staff', ?, ?, 1, 1)`,
    params: [`source:${TENANT}:staff:${accountId}`, TENANT, accountId, value],
  });
  const identifierCount = async (accountId: string) =>
    Number(
      (
        await holders.admin.query<{ n: string }>(
          `SELECT CAST(COUNT(*) AS TEXT) AS n FROM mapped_identifiers
            WHERE tenant_id = $1 AND account_id = $2`,
          [TENANT, accountId]
        )
      ).rows[0].n
    );
  const banStatus = async (accountId: string) =>
    (
      await holders.admin.query<{ status: string }>(
        `SELECT status FROM admin_coordination_state
          WHERE scope_id = $1 AND namespace = 'account_identifier_write' AND state_key = $2`,
        [TENANT, accountId]
      )
    ).rows[0]?.status;

  it('(xv) B_d waits for an import that holds B_w; the erasure after it sees the rows', async () => {
    const guard = accountIdentifierWriteGuard({ tenantId: TENANT, accountIds: ['user-1'], now: 1 });
    const holder = holders.admin;
    await holder.query('BEGIN');
    try {
      for (const statement of [...guard.openStatements, sourceRow('user-1', 'E-1')])
        await holder.query(numbered(statement.sql), statement.params);
      const ban = accountIdentifierWriteBanStatement({
        tenantId: TENANT,
        userId: 'user-1',
        now: 2,
      });
      const banned = adapters.admin.execute(ban.sql, ban.params);
      await untilBlocked(root, names.admin);
      for (const statement of guard.closeStatements)
        await holder.query(numbered(statement.sql), statement.params);
      await holder.query('COMMIT');
      await banned;
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    // The erasure's read after B_d committed sees the import's row; the ban stands.
    expect(await identifierCount('user-1')).toBe(1);
    expect(await banStatus('user-1')).toBe('banned');
  });

  it('(xv) B_d first: the import is refused with the CHECK error and nothing is committed', async () => {
    const ban = accountIdentifierWriteBanStatement({ tenantId: TENANT, userId: 'user-2', now: 3 });
    await adapters.admin.execute(ban.sql, ban.params);
    const guard = accountIdentifierWriteGuard({ tenantId: TENANT, accountIds: ['user-2'], now: 4 });
    await expect(
      adapters.admin.batch([
        ...guard.openStatements,
        sourceRow('user-2', 'E-2'),
        ...guard.closeStatements,
      ])
    ).rejects.toThrow();
    expect(await identifierCount('user-2')).toBe(0);
    expect(await banStatus('user-2')).toBe('banned');
    // The refusal split drops the banned account's row and reports it.
    const outcome = await writeIdentifierImportBatch({
      db: adapters.admin,
      tenantId: TENANT,
      rows: ['user-2'],
      accountIdOf: (accountId) => accountId,
      statementsFor: (rows) => rows.map((accountId) => sourceRow(accountId, 'E-2')),
      now: () => 5,
    });
    expect(outcome).toEqual({ written: [], refused: ['user-2'] });
    expect(await identifierCount('user-2')).toBe(0);
  });

  it('(xv) two imports naming the same two accounts in opposite order finish without a deadlock', async () => {
    const write = (db: PostgresAdapter, accounts: string[], value: string) =>
      writeIdentifierImportBatch({
        db,
        tenantId: TENANT,
        rows: accounts,
        accountIdOf: (accountId) => accountId,
        statementsFor: (rows) =>
          rows.map((accountId) => ({
            sql: `INSERT INTO mapped_identifiers (id, tenant_id, record_kind, scope_name, account_id, identifier_value, created_at, updated_at)
                  VALUES (?, ?, 'source_value', ?, ?, ?, 1, 1)`,
            params: [
              `source:${TENANT}:${value}:${accountId}`,
              TENANT,
              value,
              accountId,
              `${value}-${accountId}`,
            ],
          })),
        now: () => 6,
      });
    for (let round = 0; round < 5; round += 1) {
      const results = await Promise.all([
        write(adapters.admin, ['user-x', 'user-y'], `left-${round}`),
        write(second, ['user-y', 'user-x'], `right-${round}`),
      ]);
      expect(results.map(({ refused }) => refused)).toEqual([[], []]);
    }
    expect(await identifierCount('user-x')).toBe(10);
    expect(await identifierCount('user-y')).toBe(10);
    // Imports leave no coordination row.
    expect(await banStatus('user-x')).toBeUndefined();
  });

  it('(xvi) the tombstone waits for a commit that holds the row, then clears every personal column', async () => {
    const holder = holders.metadata;
    await holder.query(
      `INSERT INTO dynamic_group_evaluations (tenant_id, eval_kind, eval_key, user_id, input_revision,
         lease_token, lease_until, updated_at)
       VALUES ($1, 'user_evaluation', 'user-m', 'user-m', 0, 'lease-1', 9999999999999, 1)`,
      [TENANT]
    );
    await holder.query('BEGIN');
    try {
      // The DynamicGroupStore commit (K6m-gated) holding the row.
      const committed = await holder.query(
        `UPDATE dynamic_group_evaluations SET result_json = '{"groups":{}}', lease_until = 0,
           generation = generation + 1
          WHERE tenant_id = $1 AND eval_kind = 'user_evaluation' AND eval_key = 'user-m'
            AND lease_token = 'lease-1' AND status <> 'erased'`,
        [TENANT]
      );
      expect(committed.rowCount).toBe(1);
      const tombstone = tombstoneDynamicGroupEvaluationStatement({
        tenantId: TENANT,
        userId: 'user-m',
        now: 7,
      });
      const erased = adapters.metadata.execute(tombstone.sql, tombstone.params);
      await untilBlocked(root, names.metadata);
      await holder.query('COMMIT');
      await erased;
    } catch (error) {
      await holder.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    const { rows } = await holder.query(
      `SELECT status, user_id, result_json, lease_token FROM dynamic_group_evaluations
        WHERE tenant_id = $1 AND eval_kind = 'user_evaluation' AND eval_key = 'user-m'`,
      [TENANT]
    );
    expect(rows).toEqual([
      { status: 'erased', user_id: null, result_json: null, lease_token: null },
    ]);
    // The account database is apart: nothing there was touched.
    const account = await holders.account.query<{ n: string }>(
      `SELECT CAST(COUNT(*) AS TEXT) AS n FROM dynamic_group_evaluations WHERE tenant_id = $1`,
      [TENANT]
    );
    expect(account.rows[0].n).toBe('0');
  });

  it('(xvi) tombstone first: the claim is refused as group_subject_erased', async () => {
    const tombstone = tombstoneDynamicGroupEvaluationStatement({
      tenantId: TENANT,
      userId: 'user-n',
      now: 8,
    });
    await adapters.metadata.execute(tombstone.sql, tombstone.params);
    const store = new DynamicGroupStore(adapters.metadata, TENANT, {
      env: {},
      source: { tenantId: TENANT },
    } as unknown as ConstructorParameters<typeof DynamicGroupStore>[2]);
    await store.save([], BUILTIN_GROUP_FIELDS, 0, 'actor');
    let loads = 0;
    await expect(
      store.evaluate('user-n', {
        tenantId: TENANT,
        userId: 'user-n',
        version: async () => ({ core: 1, pii: 1, metadata: 1, epoch: 0 }),
        load: async () => {
          loads += 1;
          return { attributes: {}, sources: {} };
        },
      })
    ).rejects.toThrow('group_subject_erased');
    expect(loads).toBe(0);
  });
});
