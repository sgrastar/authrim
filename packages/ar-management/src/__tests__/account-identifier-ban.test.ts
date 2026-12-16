/**
 * K6: the account deletion bans further identifier writes for the account (`B_d`, here driven
 * directly or through the erasure's ban mode) in the Admin database. Every import batch of the
 * three identifier modules (stores, sources, exception lists) opens with `B_w` per account and
 * closes with `B_x`: a banned account turns `B_w` into a CHECK error, the batch rolls back, and
 * the import retries without the banned accounts' rows, which it reports as `account_deleted`.
 * Real SQLite with the Admin migrations.
 */
import { createHmac } from 'node:crypto';
import { resolve } from 'node:path';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

const state = vi.hoisted(() => ({
  adapter: undefined as Record<string, unknown> | undefined,
  audit: vi.fn(async () => undefined),
  /** The accounts the registry still knows (a `deleting` account is still routed). */
  accounts: new Set<string>(),
  keyCreated: false,
  batches: 0,
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  createAuditLog: state.audit,
  getTenantIdFromContext: () => 'tenant-a',
  requireDedicatedAdminDatabaseAdapter: () => state.adapter,
}));
vi.mock('../cross-shard-account-list', () => ({
  CrossShardAccountExactSearchService: class {
    async findAdminContacts(input: { userIds: string[] }) {
      return new Map(input.userIds.filter((id) => state.accounts.has(id)).map((id) => [id, {}]));
    }
  },
}));
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-direct-audit-shim'));

import {
  accountIdentifierWriteBanStatement,
  accountIdentifierWriteGuard,
} from '@authrim/ar-lib-core';
import { adminIdentifierSourceImportHandler } from '../identifier-sources';
import { adminIdentifierStoreImportHandler } from '../identifier-stores';
import { adminIdentifierExceptionsImportHandler } from '../identifier-exceptions';
import { eraseAccountIdentifierValues } from '../account-identifier-erasure';

const migrations = readCurrentStreamSql(resolve(__dirname, '../../../../migrations/admin/d1'));
interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  get(...params: unknown[]): unknown;
  run(...params: unknown[]): { changes: number | bigint };
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
const SQLITE_MODULE = 'node:sqlite';
const { DatabaseSync } = (await import(/* @vite-ignore */ SQLITE_MODULE)) as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};
let db: SqliteDatabase;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const sql of migrations) db.exec(sql);
  state.accounts = new Set(['user-jdoe', 'user-asmith']);
  state.keyCreated = false;
  state.batches = 0;
  state.audit.mockReset();
  state.audit.mockResolvedValue(undefined);
  const run = (sql: string, params: unknown[] = []) => {
    const result = db.prepare(sql).run(...params);
    return { success: true, rowsAffected: Number(result.changes), meta: {} };
  };
  state.adapter = {
    query: async (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params),
    queryOne: async (sql: string, params: unknown[] = []) => db.prepare(sql).get(...params) ?? null,
    execute: async (sql: string, params: unknown[] = []) => run(sql, params),
    batch: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      state.batches++;
      db.exec('BEGIN');
      try {
        const results = statements.map(({ sql, params }) => run(sql, params ?? []));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
  };
});
afterEach(() => db.close());

const keyManager = {
  idFromName: (name: string) => name,
  get: () => ({
    identifierValueHmacsRpc: async (values: string[], options?: { create?: boolean }) => {
      if (!state.keyCreated) {
        if (options?.create !== true) throw new Error('identifier_value_key_missing');
        state.keyCreated = true;
      }
      return {
        keyId: '0123456789abcdef',
        hmacs: values.map((value) => createHmac('sha256', 'test-key').update(value).digest('hex')),
      };
    },
    getExistingSecretRpc: async () => null,
  }),
};
const env = { KEY_MANAGER: keyManager, DB_ADMIN: {} };

const app = new Hono();
app.post('/sources/:name/import', adminIdentifierSourceImportHandler as never);
app.post('/stores/:name/import', adminIdentifierStoreImportHandler as never);
app.post('/exceptions/:name/import', adminIdentifierExceptionsImportHandler as never);
const post = (path: string, csv: string) =>
  app.request(path, { method: 'POST', body: JSON.stringify({ csv }) }, env);

const ban = (userId: string, now = 10) => {
  const statement = accountIdentifierWriteBanStatement({ tenantId: 'tenant-a', userId, now });
  db.prepare(statement.sql).run(...(statement.params ?? []));
};
const identifierRows = () =>
  db
    .prepare(
      `SELECT record_kind, account_id FROM mapped_identifiers
        WHERE record_kind IN ('stored_value', 'source_value', 'exception') ORDER BY 1, 2`
    )
    .all();
const coordinationRows = () =>
  db
    .prepare(
      `SELECT state_key, status, epoch_or_version FROM admin_coordination_state
        WHERE namespace = 'account_identifier_write' ORDER BY state_key`
    )
    .all();
const banned = (userId: string, epoch = 1) => ({
  state_key: userId,
  status: 'banned',
  epoch_or_version: epoch,
});

describe('identifier write ban (K6)', () => {
  it('B_w on a banned account is a CHECK error that rolls the whole batch back', async () => {
    ban('user-jdoe');
    const guard = accountIdentifierWriteGuard({
      tenantId: 'tenant-a',
      accountIds: ['user-jdoe', '*', 'user-asmith', 'user-jdoe'],
      now: 20,
    });
    // Distinct, sorted, without the unbound '*'.
    expect(guard.accountIds).toEqual(['user-asmith', 'user-jdoe']);
    const batch = state.adapter?.batch as (s: unknown[]) => Promise<unknown>;
    await expect(
      batch([
        ...guard.openStatements,
        {
          sql: `INSERT INTO mapped_identifiers (id, tenant_id, record_kind, scope_name, account_id, identifier_value, created_at, updated_at)
                VALUES ('x', 'tenant-a', 'source_value', 'staff', 'user-asmith', 'E-1', 1, 1)`,
        },
        ...guard.closeStatements,
      ])
    ).rejects.toThrow(/CHECK constraint failed/);
    expect(identifierRows()).toEqual([]);
    expect(coordinationRows()).toEqual([banned('user-jdoe')]);
  });

  it('an import leaves no coordination row behind', async () => {
    const response = await post('/sources/staff/import', 'account,value\nuser-jdoe,E-1');
    expect(response.status).toBe(200);
    expect(identifierRows()).toEqual([{ record_kind: 'source_value', account_id: 'user-jdoe' }]);
    expect(coordinationRows()).toEqual([]);
  });

  it('erasure under the ban finds what an import committed before it, and refuses later imports', async () => {
    // The import committed (the old K6 hole: after the erasure had read, before the account was
    // gone from the registry).
    expect((await post('/sources/staff/import', 'account,value\nuser-jdoe,E-1')).status).toBe(200);
    await eraseAccountIdentifierValues(env as never, {
      tenantId: 'tenant-a',
      userId: 'user-jdoe',
      ban: true,
    });
    expect(identifierRows()).toEqual([]);
    expect(coordinationRows()).toEqual([banned('user-jdoe')]);

    // The account is still `deleting` (routed) for a long time: every later import is refused.
    for (let attempt = 0; attempt < 3; attempt++) {
      const response = await post('/sources/staff/import', 'account,value\nuser-jdoe,E-2');
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        row_errors: [{ row: 2, column: 'account', code: 'account_deleted' }],
        created: 0,
      });
    }
    expect(identifierRows()).toEqual([]);
    // The refusals changed nothing of the ban (never cleared, never re-versioned by a writer).
    expect(coordinationRows()).toEqual([banned('user-jdoe')]);
  });

  it('PII-only erasure (no ban) leaves the account importable', async () => {
    expect((await post('/sources/staff/import', 'account,value\nuser-jdoe,E-1')).status).toBe(200);
    await eraseAccountIdentifierValues(env as never, { tenantId: 'tenant-a', userId: 'user-jdoe' });
    expect(coordinationRows()).toEqual([]);
    expect((await post('/sources/staff/import', 'account,value\nuser-jdoe,E-9')).status).toBe(200);
  });

  describe('refusal split: rows of a banned account are dropped, the rest written', () => {
    beforeEach(() => ban('user-jdoe'));

    it('identifier sources', async () => {
      const response = await post(
        '/sources/staff/import',
        'account,value\nuser-jdoe,E-1\nuser-asmith,E-2'
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        row_errors: [{ row: 2, column: 'account', code: 'account_deleted' }],
        created: 1,
        replaced: 0,
      });
      expect(identifierRows()).toEqual([
        { record_kind: 'source_value', account_id: 'user-asmith' },
      ]);
      // The refused batch, then the retry without the banned account.
      expect(state.batches).toBe(2);
      expect(coordinationRows()).toEqual([banned('user-jdoe')]);
    });

    it('identifier stores', async () => {
      const response = await post(
        '/stores/ids/import',
        'audience,account,identifier\napp.example,user-jdoe,I-1\napp.example,user-asmith,I-2'
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        row_errors: [{ row: 2, column: 'account', code: 'account_deleted' }],
        created: 1,
      });
      expect(identifierRows()).toEqual([
        { record_kind: 'stored_value', account_id: 'user-asmith' },
      ]);
      expect(coordinationRows()).toEqual([banned('user-jdoe')]);
    });

    it('exception lists (the list is still replaced whole for the other accounts)', async () => {
      const response = await post(
        '/exceptions/list/import',
        'account,audience,action,salt\nuser-asmith,*,block,\nuser-jdoe,*,block,\n*,app.example,block,'
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        row_errors: [{ row: 3, column: 'account', code: 'account_deleted' }],
      });
      expect(identifierRows()).toEqual([
        { record_kind: 'exception', account_id: '*' },
        { record_kind: 'exception', account_id: 'user-asmith' },
      ]);
      expect(coordinationRows()).toEqual([banned('user-jdoe')]);
    });

    it('an import naming only banned accounts writes nothing', async () => {
      const response = await post('/sources/staff/import', 'account,value\nuser-jdoe,E-1');
      expect(response.status).toBe(400);
      expect(identifierRows()).toEqual([]);
      expect(coordinationRows()).toEqual([banned('user-jdoe')]);
    });
  });
});
