// (ix) The account creation's activation batch (spec §8) against the deletion acceptance of an
// unpublished (U) account, on a real PostgreSQL with the core migration stream and two
// connections. The activation statements are the production builder of the Workers coordinator,
// run through a minimal D1 shim over one connection.
//   - Acceptance first: the activation's S0 waits on the account row, then matches nothing, and
//     neither `account.created` event is written.
//   - Activation first: the acceptance waits, then its U predicate fails (the account is active);
//     the account and both events stay.
// The acceptance here is its statements 1 and 3 with the U predicate (spec §3); the service
// around it (retry, precondition) is not under test.
// Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import type { D1DatabaseSession, D1PreparedStatement } from '@cloudflare/workers-types';
import { createLookupBlindIndex, type AccountDirectoryPublication } from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { accountActivationStatements } from '../../../ar-management/src/account-directory-coordinator';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TENANT = 'default';
const KEY = { generation: 1, secret: '0123456789abcdef0123456789abcdef' };

/** Statement 1 (CAS to `deleting` under the U predicate) and 3 of the acceptance. */
const ACCEPT_U_SQL = [
  `UPDATE identity_accounts SET lifecycle_state = 'deleting', updated_at = $3
    WHERE tenant_id = $1 AND id = $2 AND lifecycle_state IN ('active', 'deprovisioned')
      AND account_route_generation = 1
      AND directory_publication_state IN ('pending', 'active_pending_directory')`,
  `UPDATE identity_accounts SET directory_publication_state = 'disabled',
         deleted_at = COALESCE(deleted_at, $3)
    WHERE tenant_id = $1 AND id = $2 AND lifecycle_state = 'deleting'`,
];

type Bound = { sql: string; values: unknown[] };

/** The D1 session calls the activation builder makes, over one pg connection. */
function session(client: Client): D1DatabaseSession {
  const positional = (sql: string) => {
    let n = 0;
    return sql.replace(/\?/gu, () => `$${++n}`);
  };
  const statement = (sql: string, values: unknown[] = []) => ({
    sql,
    values,
    bind: (...next: unknown[]) => statement(sql, next),
    async first<T>() {
      const result = await client.query(positional(sql), values);
      return (result.rows[0] as T | undefined) ?? null;
    },
  });
  return { prepare: (sql: string) => statement(sql) } as unknown as D1DatabaseSession;
}

async function runAll(client: Client, statements: D1PreparedStatement[]): Promise<number[]> {
  const changes: number[] = [];
  for (const statement of statements as unknown as Bound[]) {
    let n = 0;
    const result = await client.query(
      statement.sql.replace(/\?/gu, () => `$${++n}`),
      statement.values
    );
    changes.push(result.rowCount ?? 0);
  }
  return changes;
}

(databaseUrl ? describe : describe.skip)(
  'Activation batch vs U acceptance on PostgreSQL (ix)',
  () => {
    const name = `aws_activation_${randomUUID().replaceAll('-', '')}`;
    let admin: Client;
    let created = false;
    let deletion: Client;
    let activation: Client;

    function dbUrl(): string {
      const url = new URL(databaseUrl ?? '');
      url.pathname = `/${name}`;
      return url.toString();
    }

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
      throw new Error('the second connection never waited on the account row lock');
    }

    async function publication(userId: string): Promise<AccountDirectoryPublication> {
      return {
        operationId: `account-create-${userId}`,
        tenantId: TENANT,
        accountId: `account:${userId}`,
        idempotencyKey: `account-create-${userId}`,
        routeProjection: {
          schemaVersion: 1,
          accountRouteGeneration: 1,
          residencyPolicyId: 'default-policy',
          targets: [
            {
              dataRole: 'tenant_core/users',
              residencyPartition: 'default',
              shardId: 'users-1',
              bindingRef: 'TDB_USERS_1',
              requiredBindingRouteGeneration: 1,
            },
            {
              dataRole: 'tenant_pii',
              residencyPartition: 'default',
              shardId: 'pii-1',
              bindingRef: 'TDB_PII_1',
              requiredBindingRouteGeneration: 1,
            },
          ],
        },
        indexes: [await createLookupBlindIndex('account_id', `account:${userId}`, KEY)],
      };
    }

    async function seedPendingAccount(userId: string) {
      await activation.query(
        `INSERT INTO identity_accounts (id, tenant_id, user_id, account_type, lifecycle_state,
         registration_state, directory_publication_state, account_route_generation,
         custom_fields_json, created_at, updated_at)
       VALUES ($1, $2, $3, 'user', 'active', 'registered', 'active_pending_directory', 1, '{}',
               1, 1)`,
        [`account:${userId}`, TENANT, userId]
      );
    }

    async function account(userId: string) {
      const { rows } = await activation.query<{
        lifecycle_state: string;
        directory_publication_state: string;
      }>(
        `SELECT lifecycle_state, directory_publication_state FROM identity_accounts
        WHERE tenant_id = $1 AND user_id = $2`,
        [TENANT, userId]
      );
      return rows[0];
    }

    async function createdEvents(userId: string) {
      const { rows } = await activation.query<{ outbox_kind: string }>(
        `SELECT outbox_kind FROM core_event_outbox
        WHERE tenant_id = $1 AND event_type = 'account.created'
          AND (subject_id = $2 OR subject_id = $3)
        ORDER BY outbox_kind`,
        [TENANT, userId, `account:${userId}`]
      );
      return rows.map((row) => row.outbox_kind);
    }

    beforeAll(async () => {
      admin = new Client({ connectionString: databaseUrl });
      await admin.connect();
      await admin.query(`CREATE DATABASE "${name}"`);
      created = true;
      deletion = new Client({ connectionString: dbUrl() });
      activation = new Client({ connectionString: dbUrl() });
      await deletion.connect();
      await activation.connect();
      const directory = new URL('../../../../migrations/core/postgresql/', import.meta.url);
      for (const file of freshInstallMigrationFiles(await readdir(directory))) {
        await deletion.query('SET search_path TO public');
        await deletion.query(
          renderPortableMigrationSql(await readFile(new URL(file, directory), 'utf8'), 'postgres')
        );
      }
    });

    beforeEach(async () => {
      await activation.query(`DELETE FROM core_event_outbox`);
    });

    afterAll(async () => {
      await deletion?.end().catch(() => undefined);
      await activation?.end().catch(() => undefined);
      if (created) await dropTestDatabase(admin, name);
      await admin?.end().catch(() => undefined);
    });

    it('acceptance first: the activation matches nothing and writes neither event', async () => {
      await seedPendingAccount('user-a');
      const statements = await accountActivationStatements(
        session(activation),
        await publication('user-a'),
        100
      );
      expect(statements).toHaveLength(3);
      await deletion.query('BEGIN');
      try {
        for (const sql of ACCEPT_U_SQL) {
          expect((await deletion.query(sql, [TENANT, 'account:user-a', 50])).rowCount).toBe(1);
        }
        const activated = (async () => {
          await activation.query('BEGIN');
          try {
            const changes = await runAll(activation, statements);
            await activation.query('COMMIT');
            return changes;
          } catch (error) {
            await activation.query('ROLLBACK').catch(() => undefined);
            throw error;
          }
        })();
        await untilBlocked();
        await deletion.query('COMMIT');
        expect(await activated).toEqual([0, 0, 0]);
      } catch (error) {
        await deletion.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      expect(await account('user-a')).toEqual({
        lifecycle_state: 'deleting',
        directory_publication_state: 'disabled',
      });
      expect(await createdEvents('user-a')).toEqual([]);
    });

    it('activation first: the waiting acceptance no longer matches U; the events stay', async () => {
      await seedPendingAccount('user-b');
      const statements = await accountActivationStatements(
        session(activation),
        await publication('user-b'),
        100
      );
      await activation.query('BEGIN');
      try {
        expect(await runAll(activation, statements)).toEqual([1, 1, 1]);
        const accepted = deletion
          .query(ACCEPT_U_SQL[0], [TENANT, 'account:user-b', 50])
          .then((result) => result.rowCount);
        await untilBlocked();
        await activation.query('COMMIT');
        expect(await accepted).toBe(0);
      } catch (error) {
        await activation.query('ROLLBACK').catch(() => undefined);
        throw error;
      }
      expect(await account('user-b')).toEqual({
        lifecycle_state: 'active',
        directory_publication_state: 'active',
      });
      expect(await createdEvents('user-b')).toEqual(['account_lifecycle', 'account_webhook']);
    });

    it('a replay of the batch inserts no event again', async () => {
      await seedPendingAccount('user-c');
      const statements = await accountActivationStatements(
        session(activation),
        await publication('user-c'),
        100
      );
      expect(await runAll(activation, statements)).toEqual([1, 1, 1]);
      expect(await runAll(activation, statements)).toEqual([0, 0, 0]);
      expect(await createdEvents('user-c')).toEqual(['account_lifecycle', 'account_webhook']);
    });
  }
);
