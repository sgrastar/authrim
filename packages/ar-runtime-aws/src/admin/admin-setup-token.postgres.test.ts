// Setup-token consumption racing on a real PostgreSQL: two independent connections each run the
// shared repository's atomic enrol-and-consume batch for the same token (credential INSERT, then
// the token UPDATE keyed on that credential, then the admin UPDATE). Connection A is held right
// after its token UPDATE (row lock taken, not committed) until connection B, which has already
// inserted its own credential, is seen waiting on that lock; then A commits. B's UPDATE then
// matches no pending row, its batch (its credential included) rolls back, and exactly one
// credential exists. A second case holds both right after their credential INSERTs.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { AdminPasskeyRepository, PostgresAdapter } from '@authrim/ar-lib-core';
import { ADMIN_RUNTIME_PERMISSION_MANIFEST } from '../../../ar-lib-core/src/db/runtime-role-permissions';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';

const adminMigrations = new URL('../../../../migrations/admin/postgresql/', import.meta.url);
const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TABLES = [
  ...ADMIN_RUNTIME_PERMISSION_MANIFEST.tables,
  ...ADMIN_RUNTIME_PERMISSION_MANIFEST.migrationTables,
];
const ADMIN = 'admin-race';
const TOKEN = 'setup-token-race';

(databaseUrl ? describe : describe.skip)('setup-token consumption on PostgreSQL', () => {
  const databaseName = `authrim_admin_setup_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let databaseCreated = false;
  let targetUrl = '';
  let observer: Pool;
  const opened: Client[] = [];

  beforeAll(async () => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${databaseName}`;
    targetUrl = url.toString();
    admin = new Pool({ connectionString: databaseUrl, max: 1 });
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    const migrator = new Client({ connectionString: targetUrl });
    await migrator.connect();
    try {
      for (const filename of freshInstallMigrationFiles(await readdir(adminMigrations))) {
        const sql = await readFile(new URL(filename, adminMigrations), 'utf8');
        await migrator.query(
          `SET search_path TO public;\n${renderPortableMigrationSql(sql, 'postgres')}`
        );
      }
    } finally {
      await migrator.end();
    }
    observer = new Pool({ connectionString: targetUrl, max: 1 });
  });

  afterAll(async () => {
    await Promise.allSettled(opened.splice(0).map((client) => client.end()));
    await observer?.end();
    if (admin) {
      if (databaseCreated) {
        for (let attempt = 0; attempt < 50; attempt += 1) {
          const { rows } = await admin.query<{ n: string }>(
            'SELECT COUNT(*) AS n FROM pg_stat_activity WHERE datname = $1',
            [databaseName]
          );
          if (Number(rows[0]?.n ?? 0) === 0) break;
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
        await admin.query(`DROP DATABASE IF EXISTS "${databaseName}" WITH (FORCE)`);
      }
      await admin.end();
    }
  });

  beforeEach(async () => {
    await observer.query(`TRUNCATE ${[...TABLES].reverse().join(', ')} CASCADE`);
    const now = Date.now();
    await observer.query(
      `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
       VALUES ($1, 'default', 'admin@example.test', 1, 'active', $2, $2)`,
      [ADMIN, now]
    );
    await observer.query(
      `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
       VALUES ($1, 'default', $2, 'pending', $3, $4, 'initial_setup')`,
      [TOKEN, ADMIN, now + 600_000, now]
    );
  });

  /**
   * An adapter on its own connection. `after` runs after each statement this connection executes
   * (inside the open transaction) and before its next one, with that statement's SQL.
   */
  function adapterOnOwnConnection(after?: (sql: string) => Promise<void>): PostgresAdapter {
    return new PostgresAdapter({
      connectionString: targetUrl,
      clientFactory: async () => {
        const client = new Client({ connectionString: targetUrl });
        await client.connect();
        opened.push(client);
        return {
          async query<T>(sql: string, params?: unknown[]) {
            const result = await client.query(sql, params);
            if (after) await after(sql);
            return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
          },
          async end() {
            await client.end();
          },
        };
      },
    });
  }

  const input = (credentialId: string) => ({
    admin_user_id: ADMIN,
    credential_id: credentialId,
    public_key: 'cHVibGlj',
    counter: 0,
    transports: ['internal'],
  });

  async function waitForLockWaiter(): Promise<void> {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const { rows } = await observer.query<{ n: string }>(
        `SELECT COUNT(*) AS n FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [databaseName]
      );
      if (Number(rows[0]?.n ?? 0) >= 1) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error('second connection never waited on the token row lock');
  }

  it('lets exactly one of two concurrent completions enrol a credential', async () => {
    let updated!: () => void;
    const aUpdated = new Promise<void>((resolve) => {
      updated = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const adapterA = adapterOnOwnConnection(async (sql) => {
      if (!/UPDATE admin_setup_tokens/u.test(sql)) return;
      updated();
      await gate;
    });
    const adapterB = adapterOnOwnConnection();
    try {
      const now = Date.now();
      const first = new AdminPasskeyRepository(adapterA).createFirstPasskeyConsumingSetupToken(
        input('cred-a'),
        { id: TOKEN, usedAt: now, usedIp: '198.51.100.1' }
      );
      await aUpdated;
      const second = new AdminPasskeyRepository(adapterB).createFirstPasskeyConsumingSetupToken(
        input('cred-b'),
        // The same millisecond and address: the outcome must not depend on distinct values.
        { id: TOKEN, usedAt: now, usedIp: '198.51.100.1' }
      );
      await waitForLockWaiter();
      release();
      const [a, b] = await Promise.all([first, second]);
      expect(a).toMatchObject({ credential_id: 'cred-a' });
      expect(b).toBeNull();
      const credentials = await observer.query<{ credential_id: string }>(
        'SELECT credential_id FROM admin_credentials'
      );
      expect(credentials.rows).toEqual([{ credential_id: 'cred-a' }]);
      const token = await observer.query<{ status: string }>(
        'SELECT status FROM admin_setup_tokens WHERE id = $1',
        [TOKEN]
      );
      expect(token.rows).toEqual([{ status: 'used' }]);
      const user = await observer.query<{ c: string }>(
        'SELECT passkey_setup_completed AS c FROM admin_users WHERE id = $1',
        [ADMIN]
      );
      expect(Number(user.rows[0]?.c)).toBe(1);
    } finally {
      release();
      await adapterA.close();
      await adapterB.close();
    }
  });

  it('lets exactly one enrol when both have inserted their credential before either claims', async () => {
    let arrived = 0;
    let bothInserted!: () => void;
    const inserted = new Promise<void>((resolve) => {
      bothInserted = resolve;
    });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const holdAfterInsert = async (sql: string) => {
      if (!/INSERT INTO admin_credentials/u.test(sql)) return;
      arrived += 1;
      if (arrived === 2) bothInserted();
      await gate;
    };
    const adapterA = adapterOnOwnConnection(holdAfterInsert);
    const adapterB = adapterOnOwnConnection(holdAfterInsert);
    try {
      const now = Date.now();
      const token = { id: TOKEN, usedAt: now, usedIp: null };
      const first = new AdminPasskeyRepository(adapterA).createFirstPasskeyConsumingSetupToken(
        input('cred-a'),
        token
      );
      const second = new AdminPasskeyRepository(adapterB).createFirstPasskeyConsumingSetupToken(
        input('cred-b'),
        token
      );
      await inserted;
      // Both inserts passed their NOT EXISTS / pending checks; neither sees the other's row.
      const uncommitted = await observer.query<{ n: string }>(
        'SELECT COUNT(*) AS n FROM admin_credentials'
      );
      expect(Number(uncommitted.rows[0]?.n)).toBe(0);
      release();
      const results = await Promise.all([first, second]);
      const winners = results.filter((result) => result !== null);
      expect(winners).toHaveLength(1);
      const credentials = await observer.query<{ id: string }>('SELECT id FROM admin_credentials');
      expect(credentials.rows).toEqual([{ id: winners[0].id }]);
      const row = await observer.query<{ status: string }>(
        'SELECT status FROM admin_setup_tokens WHERE id = $1',
        [TOKEN]
      );
      expect(row.rows).toEqual([{ status: 'used' }]);
    } finally {
      release();
      await adapterA.close();
      await adapterB.close();
    }
  });

  it('rolls the token back when the admin already has a passkey', async () => {
    const adapter = adapterOnOwnConnection();
    try {
      const repo = new AdminPasskeyRepository(adapter);
      await repo.createPasskey(input('existing'));
      expect(
        await repo.createFirstPasskeyConsumingSetupToken(input('cred-new'), {
          id: TOKEN,
          usedAt: Date.now(),
          usedIp: null,
        })
      ).toBeNull();
      const token = await observer.query<{ status: string }>(
        'SELECT status FROM admin_setup_tokens WHERE id = $1',
        [TOKEN]
      );
      expect(token.rows).toEqual([{ status: 'pending' }]);
      const count = await observer.query<{ n: string }>(
        'SELECT COUNT(*) AS n FROM admin_credentials'
      );
      expect(Number(count.rows[0]?.n)).toBe(1);
    } finally {
      await adapter.close();
    }
  });
});
