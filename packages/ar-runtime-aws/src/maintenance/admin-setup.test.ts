/**
 * The admin setup maintenance actions on a real SQLite Admin database built from the Admin D1
 * migrations (the D1 and PostgreSQL schemas are 1:1), `PRAGMA foreign_keys = ON`. The client
 * below speaks the maintenance client's interface: `$n` parameters are SQLite's `?n`, and the
 * GRANT/REVOKE statements (PostgreSQL only) are recorded instead of run. Their content is covered
 * by database.test.ts and, on a real server, by database.postgres.test.ts.
 */
import { createRequire } from 'node:module';
import path from 'node:path';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import {
  ADMIN_SETUP_TTL_SECONDS,
  adminSetupStatus,
  closeAdminSetup,
  issueAdminSetup,
  parseIssueAdminSetupInput,
} from './admin-setup';
import { adminRuntimeGrantStatements, type MaintenanceSqlClient } from './database';

type SqliteDatabase = {
  exec(sql: string): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint };
    all(...params: unknown[]): unknown[];
  };
};
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (filename: string) => SqliteDatabase;
};

let schema: string[];
let db: SqliteDatabase;
let granted: string[];
let hook: ((sql: string) => void) | undefined;

beforeAll(() => {
  schema = readCurrentStreamSql(path.resolve(__dirname, '../../../../migrations/admin/d1'));
});

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  for (const sql of schema) db.exec(sql);
  granted = [];
  hook = undefined;
});

function client(): MaintenanceSqlClient {
  return {
    connect: async () => undefined,
    end: async () => undefined,
    query: async (sql: string, values: unknown[] = []) => {
      hook?.(sql);
      if (/^(GRANT|REVOKE)\b/u.test(sql)) {
        granted.push(sql);
        return { rows: [], rowCount: null };
      }
      if (/^(BEGIN|COMMIT|ROLLBACK)$/u.test(sql)) {
        db.exec(sql);
        return { rows: [], rowCount: null };
      }
      const statement = db.prepare(sql.replace(/\$(\d+)/gu, '?$1'));
      if (/^\s*SELECT/u.test(sql)) {
        const rows = statement.all(...values) as Record<string, unknown>[];
        return { rows: rows as never[], rowCount: rows.length };
      }
      return { rows: [], rowCount: Number(statement.run(...values).changes) };
    },
  };
}

const NOW = 1_800_000_000_000;
let ids = 0;
const deps = (token = 'T'.repeat(43)) => ({
  now: () => NOW,
  token: () => token,
  id: () => `id-${(ids += 1)}`,
});

function rows(sql: string, ...params: unknown[]) {
  return db.prepare(sql).all(...params) as Record<string, unknown>[];
}
function snapshot() {
  return {
    users: rows('SELECT * FROM admin_users ORDER BY id'),
    assignments: rows('SELECT * FROM admin_role_assignments ORDER BY id'),
    tokens: rows('SELECT * FROM admin_setup_tokens ORDER BY id'),
    credentials: rows('SELECT * FROM admin_credentials ORDER BY id'),
  };
}
function addUser(id: string, email: string, extra: { is_active?: number; status?: string } = {}) {
  db.prepare(
    `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
     VALUES (?, 'default', ?, ?, ?, 1, 1)`
  ).run(id, email, extra.is_active ?? 1, extra.status ?? 'active');
}
function assignSuperAdmin(userId: string, expiresAt: number | null = null) {
  db.prepare(
    `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, expires_at, created_at)
     VALUES (?, 'default', ?, 'role_ar_super_admin', 'global', ?, 1)`
  ).run(`ra-${userId}`, userId, expiresAt);
}
function addPasskey(userId: string) {
  db.prepare(
    `INSERT INTO admin_credentials (id, tenant_id, admin_user_id, factor_role, status, credential_id, public_key, counter, created_at, updated_at)
     VALUES (?, 'default', ?, 'primary_passkey', 'active', ?, 'pk', 0, 1, 1)`
  ).run(`cred-${userId}`, userId, `cid-${userId}`);
}

describe('parseIssueAdminSetupInput', () => {
  it('lowercases the email and defaults the TTL to an hour', () => {
    expect(
      parseIssueAdminSetupInput({ action: 'issue-admin-setup', email: 'Admin@Example.COM' })
    ).toStrictEqual({ email: 'admin@example.com', ttlSeconds: 3600 });
    expect(
      parseIssueAdminSetupInput({
        action: 'issue-admin-setup',
        email: 'a@b.example',
        displayName: 'First Admin',
        ttlSeconds: 600,
      })
    ).toStrictEqual({ email: 'a@b.example', displayName: 'First Admin', ttlSeconds: 600 });
    expect(parseIssueAdminSetupInput({ email: 'a@b.example', ttlSeconds: 86_400 }).ttlSeconds).toBe(
      ADMIN_SETUP_TTL_SECONDS.max
    );
  });

  it.each([
    ['no email', {}],
    ['a non-string email', { email: 5 }],
    ['an email without a domain', { email: 'admin@' }],
    ['an email without a dot', { email: 'admin@localhost' }],
    ['an email with spaces', { email: 'ad min@example.com' }],
    ['an email with surrounding space', { email: ' admin@example.com' }],
    ['an overlong email', { email: `${'a'.repeat(64)}@${'b'.repeat(190)}.example` }],
    ['an overlong local part', { email: `${'a'.repeat(65)}@example.com` }],
    ['an empty display name', { email: 'a@b.example', displayName: '' }],
    ['a padded display name', { email: 'a@b.example', displayName: ' A' }],
    ['a control character', { email: 'a@b.example', displayName: 'A\nB' }],
    ['an overlong display name', { email: 'a@b.example', displayName: 'a'.repeat(201) }],
    ['a short TTL', { email: 'a@b.example', ttlSeconds: 599 }],
    ['a long TTL', { email: 'a@b.example', ttlSeconds: 86_401 }],
    ['a fractional TTL', { email: 'a@b.example', ttlSeconds: 600.5 }],
    ['a string TTL', { email: 'a@b.example', ttlSeconds: '600' }],
    ['an extra key', { email: 'a@b.example', role: 'owner' }],
    ['a tenant', { email: 'a@b.example', tenantId: 'other' }],
  ])('refuses %s', (_label, input) => {
    expect(() => parseIssueAdminSetupInput({ action: 'issue-admin-setup', ...input })).toThrow(
      'aws_maintenance_configuration_invalid'
    );
  });
});

describe('issueAdminSetup', () => {
  it('creates the first admin, the platform role assignment and a pending token atomically', async () => {
    const result = await issueAdminSetup(
      client(),
      { email: 'admin@example.com', displayName: 'First Admin', ttlSeconds: 3600 },
      deps()
    );
    expect(result).toStrictEqual({
      status: 'admin-setup-issued',
      adminUserId: result.adminUserId,
      email: 'admin@example.com',
      createdAdminUser: true,
      token: 'T'.repeat(43),
      expiresAt: NOW + 3_600_000,
    });
    const state = snapshot();
    expect(state.users).toHaveLength(1);
    expect(state.users[0]).toMatchObject({
      id: result.adminUserId,
      tenant_id: 'default',
      email: 'admin@example.com',
      email_verified: 1,
      name: 'First Admin',
      is_active: 1,
      status: 'active',
      passkey_setup_completed: 0,
      created_at: NOW,
      updated_at: NOW,
    });
    expect(state.assignments).toEqual([
      expect.objectContaining({
        tenant_id: 'default',
        admin_user_id: result.adminUserId,
        admin_role_id: 'role_ar_super_admin',
        scope_type: 'global',
        scope_id: null,
        expires_at: null,
        assigned_by: null,
        created_at: NOW,
      }),
    ]);
    expect(state.tokens).toEqual([
      expect.objectContaining({
        id: 'T'.repeat(43),
        tenant_id: 'default',
        admin_user_id: result.adminUserId,
        status: 'pending',
        expires_at: NOW + 3_600_000,
        used_at: null,
        created_at: NOW,
        created_by: 'initial_setup',
      }),
    ]);
    expect(state.credentials).toEqual([]);
  });

  it('generates a 256-bit base64url token by default', async () => {
    const result = await issueAdminSetup(client(), { email: 'a@b.example', ttlSeconds: 600 });
    expect(result.token).toMatch(/^[A-Za-z0-9_-]{43}$/u);
    expect(atob(result.token.replaceAll('-', '+').replaceAll('_', '/') + '=')).toHaveLength(32);
  });

  it('reuses the pending admin of the same email, revoking its earlier tokens', async () => {
    const first = await issueAdminSetup(
      client(),
      { email: 'admin@example.com', ttlSeconds: 600 },
      deps('A'.repeat(43))
    );
    const second = await issueAdminSetup(
      client(),
      { email: 'admin@example.com', displayName: 'Ignored', ttlSeconds: 600 },
      deps('B'.repeat(43))
    );
    expect(second).toMatchObject({ adminUserId: first.adminUserId, createdAdminUser: false });
    const state = snapshot();
    expect(state.users).toHaveLength(1);
    expect(state.users[0].name).toBeNull();
    expect(state.assignments).toHaveLength(1);
    expect(state.tokens.map((token) => [token.id, token.status])).toEqual([
      ['A'.repeat(43), 'revoked'],
      ['B'.repeat(43), 'pending'],
    ]);
  });

  it('adds a non-expiring assignment when only an expired one exists', async () => {
    addUser('u1', 'admin@example.com');
    assignSuperAdmin('u1', NOW - 1);
    await issueAdminSetup(client(), { email: 'admin@example.com', ttlSeconds: 600 }, deps());
    expect(
      rows('SELECT expires_at FROM admin_role_assignments ORDER BY created_at').map(
        (row) => row.expires_at
      )
    ).toEqual([NOW - 1, null]);
  });

  it('adds a non-expiring assignment when the reused admin holds only a finite one', async () => {
    addUser('u1', 'admin@example.com');
    assignSuperAdmin('u1', NOW + 3_600_000);
    await issueAdminSetup(client(), { email: 'admin@example.com', ttlSeconds: 600 }, deps());
    expect(
      rows(
        `SELECT expires_at FROM admin_role_assignments
          WHERE admin_user_id = 'u1' AND scope_type = 'global' ORDER BY created_at`
      ).map((row) => row.expires_at)
    ).toEqual([NOW + 3_600_000, null]);
  });

  it('adds nothing when the reused admin already holds a non-expiring assignment', async () => {
    addUser('u1', 'admin@example.com');
    assignSuperAdmin('u1');
    await issueAdminSetup(client(), { email: 'admin@example.com', ttlSeconds: 600 }, deps());
    expect(rows('SELECT expires_at FROM admin_role_assignments')).toEqual([{ expires_at: null }]);
  });

  it.each([
    [
      'closed',
      () => {
        addUser('u1', 'owner@example.com');
        assignSuperAdmin('u1');
        addPasskey('u1');
      },
    ],
    [
      'role_missing',
      () => {
        db.exec("DELETE FROM admin_roles WHERE id = 'role_ar_super_admin'");
      },
    ],
    [
      'pending_admin_conflict',
      () => {
        addUser('u1', 'other@example.com');
        assignSuperAdmin('u1');
      },
    ],
    [
      'admin_inactive',
      () => {
        addUser('u1', 'admin@example.com', { is_active: 0 });
      },
    ],
    [
      'admin_inactive',
      () => {
        addUser('u1', 'admin@example.com', { status: 'suspended' });
      },
    ],
    [
      'admin_has_passkey',
      () => {
        addUser('u1', 'admin@example.com');
        addPasskey('u1');
      },
    ],
  ])('refuses as %s and changes nothing', async (code, arrange) => {
    arrange();
    const before = snapshot();
    await expect(
      issueAdminSetup(client(), { email: 'admin@example.com', ttlSeconds: 600 }, deps())
    ).rejects.toThrow(`aws_admin_setup_${code}`);
    expect(snapshot()).toEqual(before);
  });

  it('ignores an expired or inactive super admin when deciding whether setup is closed', async () => {
    addUser('u1', 'admin@example.com');
    assignSuperAdmin('u1', NOW - 1);
    addUser('u2', 'gone@example.com', { is_active: 0 });
    addPasskey('u2');
    // u1's assignment has expired and u2 holds none: setup is not closed.
    await expect(
      issueAdminSetup(client(), { email: 'admin@example.com', ttlSeconds: 600 }, deps())
    ).resolves.toMatchObject({ adminUserId: 'u1' });
  });

  it('refuses, writing nothing, when an enrolment commits before the token insert', async () => {
    hook = (sql) => {
      if (sql.includes('INSERT INTO admin_setup_tokens')) {
        // The pending admin finishes enrolling between the first check and the token insert.
        const user = rows('SELECT id FROM admin_users')[0].id as string;
        addPasskey(user);
      }
    };
    const before = snapshot();
    await expect(
      issueAdminSetup(client(), { email: 'admin@example.com', ttlSeconds: 600 }, deps())
    ).rejects.toThrow('aws_admin_setup_closed');
    expect(snapshot()).toEqual(before);
  });

  it('rolls everything back when a later statement fails', async () => {
    hook = (sql) => {
      if (sql.includes('UPDATE admin_setup_tokens')) throw new Error('connection lost');
    };
    await expect(
      issueAdminSetup(client(), { email: 'admin@example.com', ttlSeconds: 600 }, deps())
    ).rejects.toThrow('connection lost');
    expect(snapshot()).toEqual({ users: [], assignments: [], tokens: [], credentials: [] });
  });
});

describe('closeAdminSetup', () => {
  it('refuses while nobody can sign in, changing nothing', async () => {
    addUser('u1', 'admin@example.com');
    assignSuperAdmin('u1');
    db.prepare(
      `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at)
       VALUES ('t1', 'default', 'u1', 'pending', ?, 1)`
    ).run(NOW + 1000);
    await expect(
      closeAdminSetup(client(), 'p_admin_runtime', 'setup', { now: () => NOW })
    ).rejects.toThrow('aws_admin_setup_not_enrolled');
    expect(granted).toEqual([]);
    expect(rows('SELECT status FROM admin_setup_tokens')).toEqual([{ status: 'pending' }]);
  });

  it('re-applies read_only and revokes pending tokens, idempotently', async () => {
    addUser('u1', 'admin@example.com');
    assignSuperAdmin('u1');
    addPasskey('u1');
    addUser('u2', 'second@example.com');
    for (const [id, user, status] of [
      ['t1', 'u1', 'used'],
      ['t2', 'u2', 'pending'],
      ['t3', 'u2', 'pending'],
    ])
      db.prepare(
        `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at)
         VALUES (?, 'default', ?, ?, ?, 1)`
      ).run(id, user, status, NOW + 1000);
    expect(
      await closeAdminSetup(client(), 'p_admin_runtime', 'setup', { now: () => NOW })
    ).toStrictEqual({
      status: 'admin-setup-closed',
      runtimeProfile: 'read_only',
      revokedTokens: 2,
    });
    expect(granted).toEqual(adminRuntimeGrantStatements('p_admin_runtime', 'read_only'));
    expect(rows('SELECT id, status FROM admin_setup_tokens ORDER BY id')).toEqual([
      { id: 't1', status: 'used' },
      { id: 't2', status: 'revoked' },
      { id: 't3', status: 'revoked' },
    ]);
    granted = [];
    expect(
      await closeAdminSetup(client(), 'p_admin_runtime', 'setup', { now: () => NOW })
    ).toMatchObject({
      revokedTokens: 0,
    });
    expect(granted).toEqual(adminRuntimeGrantStatements('p_admin_runtime', 'read_only'));
  });

  it('keeps a configured write profile instead of lowering it to read_only (after phase two)', async () => {
    addUser('u1', 'admin@example.com');
    assignSuperAdmin('u1');
    addPasskey('u1');
    for (const profile of ['administration', 'settings', 'read_only'] as const) {
      granted = [];
      expect(
        await closeAdminSetup(client(), 'p_admin_runtime', profile, { now: () => NOW })
      ).toStrictEqual({ status: 'admin-setup-closed', runtimeProfile: profile, revokedTokens: 0 });
      expect(granted).toEqual(adminRuntimeGrantStatements('p_admin_runtime', profile));
    }
  });

  it('refuses an invalid runtime role name before any query', async () => {
    await expect(closeAdminSetup(client(), 'Bad-Role', 'setup')).rejects.toThrow(
      'aws_database_initialization_invalid'
    );
  });
});

describe('adminSetupStatus', () => {
  const token = (id: string, user: string, status: string, expiresAt: number) =>
    db
      .prepare(
        `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at)
         VALUES (?, 'default', ?, ?, ?, 1)`
      )
      .run(id, user, status, expiresAt);

  it('reports nothing pending on an empty Admin database', async () => {
    expect(await adminSetupStatus(client(), { now: () => NOW })).toStrictEqual({
      status: 'admin-setup-status',
      enrolled: false,
      pendingToken: false,
      pendingExpiresAt: null,
    });
  });

  it('reports the latest unexpired pending token, ignoring expired, used and revoked ones', async () => {
    addUser('u1', 'admin@example.com');
    assignSuperAdmin('u1');
    token('t1', 'u1', 'pending', NOW - 1);
    token('t2', 'u1', 'pending', NOW + 1000);
    token('t3', 'u1', 'pending', NOW + 5000);
    token('t4', 'u1', 'used', NOW + 9000);
    token('t5', 'u1', 'revoked', NOW + 9000);
    const before = snapshot();
    const result = await adminSetupStatus(client(), { now: () => NOW });
    expect(result).toStrictEqual({
      status: 'admin-setup-status',
      enrolled: false,
      pendingToken: true,
      pendingExpiresAt: NOW + 5000,
    });
    // Read-only, and no token id, email or user id in the result.
    expect(snapshot()).toEqual(before);
    expect(granted).toEqual([]);
    expect(JSON.stringify(result)).not.toMatch(/t3|admin@example\.com|u1/u);
  });

  it('reports enrolment by the closed predicate, and a token still pending until close', async () => {
    addUser('u1', 'admin@example.com');
    assignSuperAdmin('u1');
    addPasskey('u1');
    token('t1', 'u1', 'pending', NOW + 1000);
    expect(await adminSetupStatus(client(), { now: () => NOW })).toMatchObject({
      enrolled: true,
      pendingToken: true,
    });
    await closeAdminSetup(client(), 'p_admin_runtime', 'setup', { now: () => NOW });
    expect(await adminSetupStatus(client(), { now: () => NOW })).toStrictEqual({
      status: 'admin-setup-status',
      enrolled: true,
      pendingToken: false,
      pendingExpiresAt: null,
    });
  });

  it('reads a BIGINT expiry returned as a string, and refuses a malformed one', async () => {
    const stub = (value: unknown): MaintenanceSqlClient => ({
      connect: async () => undefined,
      end: async () => undefined,
      query: (async (sql: string) =>
        sql.includes('admin_setup_tokens')
          ? { rows: [{ expires_at: value }], rowCount: 1 }
          : { rows: [], rowCount: 0 }) as MaintenanceSqlClient['query'],
    });
    await expect(
      adminSetupStatus(stub(String(NOW + 7)), { now: () => NOW })
    ).resolves.toMatchObject({ pendingExpiresAt: NOW + 7 });
    await expect(adminSetupStatus(stub('soon'), { now: () => NOW })).rejects.toThrow(
      'aws_maintenance_configuration_invalid'
    );
  });
});
