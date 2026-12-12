// The admin-postgresql stream (migrations/admin/postgresql) on a real PostgreSQL: the 75 consolidated
// Admin tables and 1 view (0 triggers), their constraints, the view's direct and group-derived rows,
// and a sign-in-shaped sequence through the shared Admin repositories.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  AdminPasskeyRepository,
  AdminSessionRepository,
  PostgresAdapter,
} from '@authrim/ar-lib-core';
import { ADMIN_RUNTIME_PERMISSION_MANIFEST } from '../../../ar-lib-core/src/db/runtime-role-permissions';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { createAwsAdminDatabaseAdapter } from './admin-database';

const adminMigrations = new URL('../../../../migrations/admin/postgresql/', import.meta.url);

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;

const TABLES = [
  ...ADMIN_RUNTIME_PERMISSION_MANIFEST.tables,
  ...ADMIN_RUNTIME_PERMISSION_MANIFEST.migrationTables,
] as const;

// The columns of the D1 view, in its order (migrations/admin/d1/002_0_5_1_admin_delta.sql).
const VIEW_COLUMNS = [
  'id',
  'tenant_id',
  'admin_user_id',
  'admin_role_id',
  'scope_type',
  'scope_id',
  'expires_at',
  'assigned_by',
  'created_at',
  'source',
  'admin_group_id',
  'group_member_id',
  'group_grant_id',
];

const NOW = 1_700_000_000_000;

(databaseUrl ? describe : describe.skip)('admin-postgresql schema on PostgreSQL', () => {
  // A database of its own, so the files sharing the CI server cannot collide with these tables.
  const databaseName = `authrim_admin_pg_${randomUUID().replaceAll('-', '')}`;
  let admin: Pool;
  let databaseCreated = false;
  let pool: Pool;
  let adapter: PostgresAdapter;
  let targetUrlForAdmin = '';

  beforeAll(async () => {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${databaseName}`;
    const targetUrl = url.toString();
    targetUrlForAdmin = targetUrl;
    admin = new Pool({ connectionString: databaseUrl, max: 1 });
    await admin.query(`CREATE DATABASE "${databaseName}"`);
    databaseCreated = true;
    // The admin-postgresql stream, applied as the fresh-install plan renders it, on one connection
    // that is closed afterwards.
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
    pool = new Pool({ connectionString: targetUrl, max: 2 });
    adapter = new PostgresAdapter({
      connectionString: targetUrl,
      clientFactory: async () => {
        const client = await pool.connect();
        return {
          async query<T>(sql: string, params?: unknown[]) {
            const result = await client.query(sql, params);
            return { rows: result.rows as T[], rowCount: result.rowCount ?? result.rows.length };
          },
          async end() {
            client.release();
          },
        };
      },
    });
  });

  afterAll(async () => {
    await adapter?.close();
    await pool?.end();
    if (admin) {
      if (databaseCreated) {
        // `end()` returns once the client has said goodbye; the server may still be closing that
        // session. Dropping with FORCE then terminates it, and the FATAL it sends reaches a socket
        // nobody listens on any more (an unhandled error that fails the run). So wait until the
        // database has no session left; FORCE stays only as the last resort.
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
    await pool.query(`TRUNCATE ${[...TABLES].reverse().join(', ')} CASCADE`);
  });

  async function insert(table: string, row: Record<string, unknown>): Promise<void> {
    const columns = Object.keys(row);
    await pool.query(
      `INSERT INTO ${table} (${columns.join(', ')})
       VALUES (${columns.map((_, index) => `$${index + 1}`).join(', ')})`,
      columns.map((column) => row[column])
    );
  }

  function adminUser(id: string, tenantId: string, email = `${id}@example.test`) {
    return { id, tenant_id: tenantId, email, created_at: NOW, updated_at: NOW };
  }

  function role(id: string, tenantId: string, name: string) {
    return { id, tenant_id: tenantId, name, created_at: NOW, updated_at: NOW };
  }

  async function rejection(promise: Promise<unknown>): Promise<string | undefined> {
    try {
      await promise;
    } catch (error) {
      return (error as { code?: string }).code;
    }
    return undefined;
  }

  it('returns BIGINT and COUNT(*) as numbers through the Admin factory only', async () => {
    await insert('admin_users', adminUser('u-int8', 't-int8'));
    const sql =
      'SELECT created_at, (SELECT COUNT(*) FROM admin_users) AS n FROM admin_users WHERE id = ?';
    const viaFactory = createAwsAdminDatabaseAdapter(targetUrlForAdmin);
    try {
      const row = await viaFactory.queryOne<{ created_at: unknown; n: unknown }>(sql, ['u-int8']);
      expect(row).toEqual({ created_at: NOW, n: 1 });
      expect(typeof row?.created_at).toBe('number');
      expect(typeof row?.n).toBe('number');
    } finally {
      await viaFactory.close();
    }
    // The file's own adapter is a different connection and keeps node-pg's strings.
    const raw = await adapter.queryOne<{ created_at: unknown; n: unknown }>(sql, ['u-int8']);
    expect(raw).toEqual({ created_at: String(NOW), n: '1' });
  });

  it('creates the 75 consolidated admin tables and 1 view with 0 triggers', async () => {
    expect(TABLES).toHaveLength(75);
    const { rows } = await pool.query<{ table_name: string; table_type: string }>(
      `SELECT table_name, table_type FROM information_schema.tables WHERE table_schema = 'public'`
    );
    const byName = (a: { table_name: string }, b: { table_name: string }) =>
      a.table_name < b.table_name ? -1 : 1;
    expect([...rows].sort(byName)).toEqual(
      [
        ...TABLES.map((name) => ({ table_name: name, table_type: 'BASE TABLE' })),
        { table_name: 'admin_effective_role_assignments', table_type: 'VIEW' },
      ].sort(byName)
    );
    const columns = await pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'admin_effective_role_assignments'
        ORDER BY ordinal_position`
    );
    expect(columns.rows.map((row) => row.column_name)).toEqual(VIEW_COLUMNS);
    const triggers = await pool.query('SELECT 1 FROM information_schema.triggers');
    expect(triggers.rows).toEqual([]);
  });

  it('rejects rows the D1 constraints reject', async () => {
    await insert('admin_users', adminUser('u1', 't1', 'same@example.test'));
    await insert('admin_roles', role('r1', 't1', 'operator'));
    await insert('admin_roles', role('role_ar_super_admin', 'default', 'ar_super_admin'));
    await insert('admin_groups', {
      id: 'g1',
      tenant_id: 't1',
      group_key: 'ops',
      display_name: 'Ops',
      created_at: NOW,
      updated_at: NOW,
    });

    // One email per tenant.
    expect(await rejection(insert('admin_users', adminUser('u2', 't1', 'same@example.test')))).toBe(
      '23505'
    );
    await insert('admin_users', adminUser('u3', 't2', 'same@example.test'));

    const grant = {
      id: 'gr1',
      tenant_id: 't1',
      admin_group_id: 'g1',
      admin_role_id: 'r1',
      scope_id: 't1',
      created_at: NOW,
      updated_at: NOW,
    };
    // A group gives roles for its own tenant only, and never the platform role.
    expect(await rejection(insert('admin_group_role_grants', { ...grant, scope_id: 't2' }))).toBe(
      '23514'
    );
    expect(
      await rejection(
        insert('admin_group_role_grants', { ...grant, admin_role_id: 'role_ar_super_admin' })
      )
    ).toBe('23514');
    expect(
      await rejection(insert('admin_group_role_grants', { ...grant, scope_type: 'global' }))
    ).toBe('23514');
    await insert('admin_group_role_grants', grant);

    expect(
      await rejection(
        insert('admin_group_members', {
          id: 'm1',
          tenant_id: 't1',
          admin_group_id: 'g1',
          member_type: 'admin_group',
          admin_user_id: 'u1',
          created_at: NOW,
        })
      )
    ).toBe('23514');

    // Foreign keys between the tables hold.
    expect(
      await rejection(
        insert('admin_sessions', {
          id: 's1',
          tenant_id: 't1',
          admin_user_id: 'missing',
          created_at: NOW,
          expires_at: NOW + 1,
        })
      )
    ).toBe('23503');

    const notice = {
      scope_type: 'platform',
      severity: 'info',
      source: 'system',
      category: 'operations',
      title: 'Notice',
      created_at: NOW,
    };
    // A platform notice names no tenant.
    expect(await rejection(insert('admin_notices', { ...notice, id: 'n0', tenant_id: 't1' }))).toBe(
      '23514'
    );
    // One open notice per deduplication key; a resolved one may be raised again.
    await insert('admin_notices', { ...notice, id: 'n1', deduplication_key: 'k' });
    expect(
      await rejection(insert('admin_notices', { ...notice, id: 'n2', deduplication_key: 'k' }))
    ).toBe('23505');
    await pool.query('UPDATE admin_notices SET resolved_at = $1 WHERE id = $2', [NOW, 'n1']);
    await insert('admin_notices', { ...notice, id: 'n2', deduplication_key: 'k' });

    // Cross-factor credential_id uniqueness holds on admin_credentials without triggers.
    await insert('admin_credentials', {
      id: 'cred-row-1',
      tenant_id: 't1',
      admin_user_id: 'u1',
      factor_role: 'primary_passkey',
      status: 'active',
      credential_id: 'shared-cred-id',
      public_key: 'cose-1',
      created_at: NOW,
      updated_at: NOW,
    });
    expect(
      await rejection(
        insert('admin_credentials', {
          id: 'cred-row-2',
          tenant_id: 't1',
          admin_user_id: 'u1',
          factor_role: 'second_factor_webauthn',
          status: 'active',
          credential_id: 'shared-cred-id',
          public_key: 'cose-2',
          created_at: NOW,
          updated_at: NOW,
        })
      )
    ).toBe('23505');

    // Deleting an admin takes their rows with it.
    await insert('admin_sessions', {
      id: 's1',
      tenant_id: 't1',
      admin_user_id: 'u1',
      created_at: NOW,
      expires_at: NOW + 1,
    });
    await pool.query('DELETE FROM admin_users WHERE id = $1', ['u1']);
    expect((await pool.query('SELECT 1 FROM admin_sessions')).rows).toEqual([]);
  });

  it('returns direct and group-derived assignments as the D1 view does', async () => {
    await insert('admin_users', adminUser('u1', 't1'));
    await insert('admin_users', adminUser('u2', 't2'));
    await insert('admin_roles', role('r1', 't1', 'operator'));
    await insert('admin_roles', role('r2', 't1', 'auditor'));
    await insert('admin_role_assignments', {
      id: 'a1',
      tenant_id: 't1',
      admin_user_id: 'u1',
      admin_role_id: 'r1',
      scope_type: 'tenant',
      scope_id: 't1',
      expires_at: 2_200_000_000_000,
      assigned_by: 'u0',
      created_at: NOW,
    });
    await insert('admin_groups', {
      id: 'g1',
      tenant_id: 't1',
      group_key: 'ops',
      display_name: 'Ops',
      created_at: NOW,
      updated_at: NOW,
    });
    await insert('admin_group_role_grants', {
      id: 'gr1',
      tenant_id: 't1',
      admin_group_id: 'g1',
      admin_role_id: 'r2',
      scope_id: 't1',
      assigned_by: 'u0',
      created_at: NOW + 1,
      updated_at: NOW + 1,
    });
    await insert('admin_group_members', {
      id: 'm1',
      tenant_id: 't1',
      admin_group_id: 'g1',
      admin_user_id: 'u1',
      created_at: NOW,
    });
    // An administrator of another tenant listed in the group gets nothing through it.
    await insert('admin_group_members', {
      id: 'm2',
      tenant_id: 't1',
      admin_group_id: 'g1',
      admin_user_id: 'u2',
      created_at: NOW,
    });

    const { rows } = await pool.query(
      'SELECT * FROM admin_effective_role_assignments ORDER BY source, id'
    );
    expect(rows).toEqual([
      {
        id: 'a1',
        tenant_id: 't1',
        admin_user_id: 'u1',
        admin_role_id: 'r1',
        scope_type: 'tenant',
        scope_id: 't1',
        // node-pg returns BIGINT as a string.
        expires_at: '2200000000000',
        assigned_by: 'u0',
        created_at: String(NOW),
        source: 'direct',
        admin_group_id: null,
        group_member_id: null,
        group_grant_id: null,
      },
      {
        id: 'group:m1:gr1',
        tenant_id: 't1',
        admin_user_id: 'u1',
        admin_role_id: 'r2',
        scope_type: 'tenant',
        scope_id: 't1',
        expires_at: null,
        assigned_by: 'u0',
        created_at: String(NOW + 1),
        source: 'group',
        admin_group_id: 'g1',
        group_member_id: 'm1',
        group_grant_id: 'gr1',
      },
    ]);

    // Removing the membership takes the group's role away at once.
    await pool.query('DELETE FROM admin_group_members WHERE id = $1', ['m1']);
    const after = await pool.query<{ source: string }>(
      'SELECT source FROM admin_effective_role_assignments'
    );
    expect(after.rows).toEqual([{ source: 'direct' }]);
  });

  it('runs a sign-in through the shared Admin repositories', async () => {
    await insert('admin_users', adminUser('u1', 't1'));
    await insert('admin_credentials', {
      id: 'pk1',
      tenant_id: 't1',
      admin_user_id: 'u1',
      factor_role: 'primary_passkey',
      status: 'active',
      credential_id: 'cred-1',
      public_key: 'cose',
      counter: 4,
      created_at: NOW,
      updated_at: NOW,
    });

    const passkeys = new AdminPasskeyRepository(adapter);
    expect((await passkeys.findByCredentialId('cred-1'))?.id).toBe('pk1');
    // The signature counter only moves forward and does not mutate updated_at (standby-compatible).
    await expect(passkeys.updateCounter('pk1', 5)).resolves.toBe(true);
    await expect(passkeys.updateCounter('pk1', 5)).resolves.toBe(false);
    await expect(passkeys.updateCounter('pk1', 3)).resolves.toBe(false);
    const counter = await pool.query<{
      counter: string;
      last_used_at: string | null;
      updated_at: string;
    }>('SELECT counter, last_used_at, updated_at FROM admin_credentials WHERE id = $1', ['pk1']);
    expect(Number(counter.rows[0]?.counter)).toBe(5);
    expect(counter.rows[0]?.last_used_at).not.toBeNull();
    expect(Number(counter.rows[0]?.updated_at)).toBe(NOW);

    // The session INSERT binds mfa_verified as 1/0.
    const sessions = new AdminSessionRepository(adapter, 't1');
    const expiresAt = Date.now() + 3_600_000;
    const created = await sessions.createSession({
      id: 's1',
      tenant_id: 't1',
      admin_user_id: 'u1',
      ip_address: '192.0.2.1',
      user_agent: 'test',
      expires_at: expiresAt,
      mfa_verified: false,
      passkey_credential_id: 'cred-1',
    });
    expect(created.id).toBe('s1');
    await sessions.createSession({
      id: 's2',
      tenant_id: 't1',
      admin_user_id: 'u1',
      expires_at: expiresAt,
      mfa_verified: true,
    });
    const stored = await pool.query<{
      id: string;
      mfa_verified: string;
      expires_at: string;
      passkey_credential_id: string | null;
    }>(
      'SELECT id, mfa_verified, expires_at, passkey_credential_id FROM admin_sessions ORDER BY id'
    );
    expect(
      stored.rows.map((row) => ({
        id: row.id,
        mfa_verified: Number(row.mfa_verified),
        expires_at: Number(row.expires_at),
        passkey_credential_id: row.passkey_credential_id,
      }))
    ).toEqual([
      { id: 's1', mfa_verified: 0, expires_at: expiresAt, passkey_credential_id: 'cred-1' },
      { id: 's2', mfa_verified: 1, expires_at: expiresAt, passkey_credential_id: null },
    ]);

    // The driver returns BIGINT as a decimal string ("0" is truthy); the repository must still
    // read the stored flag and times by value.
    const unverified = await sessions.getSession('s1');
    expect(unverified?.mfa_verified).toBe(false);
    expect(unverified?.expires_at).toBe(expiresAt);
    expect((await sessions.getSession('s2'))?.mfa_verified).toBe(true);

    // The session check finds a live session of the tenant only.
    expect(unverified?.id).toBe('s1');
    expect(await new AdminSessionRepository(adapter, 't2').getSession('s1')).toBeNull();
    await expect(sessions.recordPasskeyVerification('s1', 'cred-1')).resolves.toBe(true);
  });
});
