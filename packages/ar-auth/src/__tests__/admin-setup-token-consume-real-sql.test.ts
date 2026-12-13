/**
 * Setup-token consumption on a real SQLite Admin database built from the Admin D1 migrations,
 * with `PRAGMA foreign_keys = ON` on every connection.
 *
 * The adapter below mirrors the two batch contracts the repository must be correct on:
 * - `d1`: the batch is one transaction that runs every statement, commits, and only then checks
 *   `expectedRowsAffected` (as D1Adapter does: D1 cannot abort a batch part-way);
 * - `transactional`: a mismatch rolls the whole transaction back (as PostgresAdapter does).
 *
 * The race test drives the real completion route twice, each on its own connection to the same
 * database file, and holds both requests after their token pre-check until both have passed it.
 */
import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { AdminPasskeyRepository } from '@authrim/ar-lib-core';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';

type SqliteDatabase = {
  exec(sql: string): void;
  close(): void;
  prepare(sql: string): {
    run(...params: unknown[]): { changes: number | bigint };
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  };
};
const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (filename: string) => SqliteDatabase;
};

const webauthn = vi.hoisted(() => ({
  generateRegistrationOptions: vi.fn(),
  verifyRegistrationResponse: vi.fn(),
  generateAuthenticationOptions: vi.fn(),
  verifyAuthenticationResponse: vi.fn(),
}));
vi.mock('@simplewebauthn/server', () => webauthn);
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  // The route's own adapter: the connection-backed one each test passes as DB_ADMIN.
  requireDedicatedAdminDatabaseAdapter: (env: { DB_ADMIN: unknown }) => env.DB_ADMIN,
}));

import { adminSetupApiApp } from '../admin-setup-api';

type BatchMode = 'd1' | 'transactional';

function connect(file: string): SqliteDatabase {
  const db = new DatabaseSync(file);
  db.exec('PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  return db;
}

function adapterOver(db: SqliteDatabase, mode: BatchMode): DatabaseAdapter {
  const bind = (params: unknown[] = []) =>
    params.map((value) => (value === undefined ? null : value));
  const adapter = {
    query: async (sql: string, params?: unknown[]) => db.prepare(sql).all(...bind(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      db.prepare(sql).get(...bind(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => ({
      success: true,
      rowsAffected: Number(db.prepare(sql).run(...bind(params)).changes),
    }),
    batch: async (
      statements: Array<{ sql: string; params?: unknown[]; expectedRowsAffected?: number }>
    ) => {
      db.exec('BEGIN IMMEDIATE');
      const results: Array<{ success: boolean; rowsAffected: number }> = [];
      try {
        for (const statement of statements) {
          const rowsAffected = Number(
            db.prepare(statement.sql).run(...bind(statement.params)).changes
          );
          if (
            mode === 'transactional' &&
            statement.expectedRowsAffected !== undefined &&
            rowsAffected !== statement.expectedRowsAffected
          ) {
            throw new Error('database_batch_rows_affected_mismatch');
          }
          results.push({ success: true, rowsAffected });
        }
        db.exec('COMMIT');
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      // D1 reports a mismatch only after the batch committed.
      statements.forEach((statement, index) => {
        if (
          statement.expectedRowsAffected !== undefined &&
          results[index].rowsAffected !== statement.expectedRowsAffected
        ) {
          throw new Error('database_batch_rows_affected_mismatch');
        }
      });
      return results;
    },
  };
  return adapter as unknown as DatabaseAdapter;
}

const ADMIN = 'admin-1';
const TOKEN = 'setup-token-1';
const ORIGIN = 'https://admin.example.com';
let template: string;
let directory: string;
let file: string;
let connections: SqliteDatabase[];

function seed(db: SqliteDatabase, token: { status?: string; expiresAt?: number } = {}) {
  const now = Date.now();
  db.prepare(
    `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
     VALUES (?, 'default', 'admin@example.com', 1, 'active', ?, ?)`
  ).run(ADMIN, now, now);
  db.prepare(
    `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
     VALUES (?, 'default', ?, ?, ?, ?, 'initial_setup')`
  ).run(TOKEN, ADMIN, token.status ?? 'pending', token.expiresAt ?? now + 60_000, now);
}

function open(): SqliteDatabase {
  const db = connect(file);
  connections.push(db);
  return db;
}

function counts(db: SqliteDatabase) {
  return {
    credentials: Number(
      (db.prepare('SELECT COUNT(*) AS n FROM admin_credentials').get() as { n: number }).n
    ),
    token: db
      .prepare('SELECT status, used_at, used_ip FROM admin_setup_tokens WHERE id = ?')
      .get(TOKEN) as { status: string; used_at: number | null; used_ip: string | null },
    completed: (
      db
        .prepare('SELECT passkey_setup_completed AS c FROM admin_users WHERE id = ?')
        .get(ADMIN) as {
        c: number;
      }
    ).c,
  };
}

const input = (credentialId = 'cred-1') => ({
  admin_user_id: ADMIN,
  credential_id: credentialId,
  public_key: 'cHVibGlj',
  counter: 0,
  transports: ['internal'],
  device_name: 'Admin UI Setup Passkey',
});

beforeAll(() => {
  // Migrate once; every test starts from a copy of the migrated file.
  template = mkdtempSync(path.join(tmpdir(), 'authrim-setup-token-template-'));
  const db = connect(path.join(template, 'admin.sqlite'));
  for (const sql of readCurrentStreamSql(
    path.resolve(__dirname, '../../../../migrations/admin/d1')
  )) {
    db.exec(sql);
  }
  db.close();
});

afterAll(() => {
  rmSync(template, { recursive: true, force: true });
});

beforeEach(() => {
  directory = mkdtempSync(path.join(tmpdir(), 'authrim-setup-token-'));
  file = path.join(directory, 'admin.sqlite');
  copyFileSync(path.join(template, 'admin.sqlite'), file);
  connections = [];
});

afterEach(() => {
  for (const db of connections) db.close();
  rmSync(directory, { recursive: true, force: true });
  vi.clearAllMocks();
});

describe.each<BatchMode>(['d1', 'transactional'])(
  'createFirstPasskeyConsumingSetupToken (%s batch)',
  (mode) => {
    it('consumes a pending token, stores the passkey and completes the admin', async () => {
      const db = open();
      seed(db);
      const repo = new AdminPasskeyRepository(adapterOver(db, mode));
      const now = Date.now();
      const created = await repo.createFirstPasskeyConsumingSetupToken(input(), {
        id: TOKEN,
        usedAt: now,
        usedIp: '198.51.100.3',
      });
      expect(created).toMatchObject({ admin_user_id: ADMIN, credential_id: 'cred-1' });
      expect(counts(db)).toEqual({
        credentials: 1,
        token: { status: 'used', used_at: now, used_ip: '198.51.100.3' },
        completed: 1,
      });
      expect(
        db
          .prepare('SELECT tenant_id, factor_role, status FROM admin_credentials WHERE id = ?')
          .get(created!.id)
      ).toEqual({ tenant_id: 'default', factor_role: 'primary_passkey', status: 'active' });
    });

    it.each([
      ['expired', { expiresAt: 1 }, TOKEN, ADMIN],
      ['already used', { status: 'used' }, TOKEN, ADMIN],
      ['revoked', { status: 'revoked' }, TOKEN, ADMIN],
      ['unknown', {}, 'wrong-token', ADMIN],
    ] as const)(
      'refuses a token that is %s and writes nothing',
      async (_label, token, id, adminId) => {
        const db = open();
        seed(db, token);
        const before = counts(db);
        const repo = new AdminPasskeyRepository(adapterOver(db, mode));
        expect(
          await repo.createFirstPasskeyConsumingSetupToken(
            { ...input(), admin_user_id: adminId },
            { id, usedAt: Date.now(), usedIp: null }
          )
        ).toBeNull();
        expect(counts(db)).toEqual(before);
      }
    );

    it("refuses another admin's token", async () => {
      const db = open();
      seed(db);
      const now = Date.now();
      db.prepare(
        `INSERT INTO admin_users (id, tenant_id, email, is_active, status, created_at, updated_at)
         VALUES ('admin-2', 'default', 'other@example.com', 1, 'active', ?, ?)`
      ).run(now, now);
      const repo = new AdminPasskeyRepository(adapterOver(db, mode));
      expect(
        await repo.createFirstPasskeyConsumingSetupToken(
          { ...input(), admin_user_id: 'admin-2' },
          { id: TOKEN, usedAt: now, usedIp: null }
        )
      ).toBeNull();
      expect(counts(db)).toMatchObject({ credentials: 0, token: { status: 'pending' } });
    });

    it('never adds a second passkey for an admin who already has one', async () => {
      const db = open();
      seed(db);
      const repo = new AdminPasskeyRepository(adapterOver(db, mode));
      await repo.createPasskey(input('existing'));
      expect(
        await repo.createFirstPasskeyConsumingSetupToken(input('cred-2'), {
          id: TOKEN,
          usedAt: Date.now(),
          usedIp: null,
        })
      ).toBeNull();
      const after = counts(db);
      expect(after.credentials).toBe(1);
      // The refused credential claims nothing, so the token stays pending on both adapters.
      expect(after.token.status).toBe('pending');
    });

    it('keeps the token pending when the credential is a second factor', async () => {
      const db = open();
      seed(db);
      const now = Date.now();
      db.prepare(
        `INSERT INTO admin_credentials (id, tenant_id, admin_user_id, factor_role, status, credential_id, public_key, counter, created_at, updated_at)
         VALUES ('second', 'default', ?, 'second_factor_webauthn', 'active', 'cred-second', 'cGs=', 0, ?, ?)`
      ).run(ADMIN, now, now);
      const repo = new AdminPasskeyRepository(adapterOver(db, mode));
      expect(
        await repo.createFirstPasskeyConsumingSetupToken(input('cred-second'), {
          id: TOKEN,
          usedAt: now,
          usedIp: null,
        })
      ).toBeNull();
      expect(counts(db)).toMatchObject({
        credentials: 1,
        token: { status: 'pending', used_at: null },
        completed: 0,
      });
    });

    it('a refused request in the same millisecond does not let a later one enrol behind a 401', async () => {
      // A presents a credential already registered as a second factor; B follows with a usable
      // one in the same millisecond. Whatever B is told, the database must agree with it.
      const db = open();
      seed(db);
      const now = Date.now();
      db.prepare(
        `INSERT INTO admin_credentials (id, tenant_id, admin_user_id, factor_role, status, credential_id, public_key, counter, created_at, updated_at)
         VALUES ('second', 'default', ?, 'second_factor_webauthn', 'active', 'cred-second', 'cGs=', 0, ?, ?)`
      ).run(ADMIN, now, now);
      const repo = new AdminPasskeyRepository(adapterOver(db, mode));
      const token = { id: TOKEN, usedAt: now, usedIp: null };
      expect(
        await repo.createFirstPasskeyConsumingSetupToken(input('cred-second'), token)
      ).toBeNull();
      const b = await repo.createFirstPasskeyConsumingSetupToken(input('cred-b'), token);
      const primaries = db
        .prepare(
          "SELECT id, credential_id FROM admin_credentials WHERE factor_role = 'primary_passkey'"
        )
        .all() as Array<{ id: string; credential_id: string }>;
      if (b === null) {
        expect(primaries).toEqual([]);
        expect(counts(db)).toMatchObject({ token: { status: 'pending' }, completed: 0 });
      } else {
        expect(primaries).toEqual([{ id: b.id, credential_id: 'cred-b' }]);
        expect(counts(db)).toMatchObject({ token: { status: 'used' }, completed: 1 });
      }
      // With the claim carried by the request's own credential row, B simply succeeds.
      expect(b).not.toBeNull();
    });

    it('propagates errors other than a rows-affected mismatch', async () => {
      const db = open();
      seed(db);
      const adapter = adapterOver(db, mode);
      adapter.batch = vi.fn(async () => {
        throw new Error('database unavailable');
      });
      await expect(
        new AdminPasskeyRepository(adapter).createFirstPasskeyConsumingSetupToken(input(), {
          id: TOKEN,
          usedAt: Date.now(),
          usedIp: null,
        })
      ).rejects.toThrow('database unavailable');
    });
  }
);

describe('concurrent setup passkey completions', () => {
  function createKv(initial: Record<string, string>) {
    const values = new Map(Object.entries(initial));
    return {
      get: vi.fn(async (key: string) => values.get(key) ?? null),
      put: vi.fn(async (key: string, value: string) => {
        values.set(key, value);
      }),
      delete: vi.fn(async (key: string) => {
        values.delete(key);
      }),
    };
  }

  it.each<BatchMode>(['d1', 'transactional'])(
    'lets exactly one of two completions for one token enrol a credential (%s batch)',
    async (mode) => {
      seed(open());
      const challenge = (id: string): [string, string] => [
        `admin_setup:challenge:${id}`,
        JSON.stringify({
          challenge: `reg-${id}`,
          rpID: 'admin.example.com',
          origin: ORIGIN,
          userId: ADMIN,
          token: TOKEN,
        }),
      ];
      const kv = createKv(Object.fromEntries([challenge('ch-a'), challenge('ch-b')]));

      // Both requests have passed the route's token pre-check before either one writes.
      let arrived = 0;
      let release!: () => void;
      const bothArrived = new Promise<void>((resolve) => {
        release = resolve;
      });
      webauthn.verifyRegistrationResponse.mockImplementation(
        async (options: { expectedChallenge: string }) => {
          arrived += 1;
          if (arrived === 2) release();
          await bothArrived;
          return {
            verified: true,
            registrationInfo: {
              credential: {
                id: options.expectedChallenge === 'reg-ch-a' ? 'credA' : 'credB',
                publicKey: new Uint8Array([1, 2]),
                counter: 0,
              },
            },
          };
        }
      );

      const complete = (challengeId: string) =>
        adminSetupApiApp.request(
          '/api/admin/setup-token/passkey/complete',
          {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              token: TOKEN,
              challenge_id: challengeId,
              origin: ORIGIN,
              passkey_response: { id: 'x', response: { transports: ['internal'] } },
            }),
          },
          {
            // An independent connection per request.
            DB_ADMIN: adapterOver(open(), mode),
            AUTHRIM_CONFIG: kv,
            ADMIN_UI_URL: ORIGIN,
          }
        );

      const responses = await Promise.all([complete('ch-a'), complete('ch-b')]);
      const statuses = responses.map((response) => response.status).sort();
      expect(statuses).toEqual([200, 401]);
      const loser = responses.find((response) => response.status === 401)!;
      await expect(loser.json()).resolves.toEqual({
        error: 'invalid_token',
        error_description: 'Invalid or expired token',
      });
      const db = open();
      expect(counts(db)).toMatchObject({ credentials: 1, token: { status: 'used' }, completed: 1 });
    }
  );
});
