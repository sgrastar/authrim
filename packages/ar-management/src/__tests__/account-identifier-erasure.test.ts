import { createHmac } from 'node:crypto';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ adapter: undefined as Record<string, unknown> | undefined }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  requireDedicatedAdminDatabaseAdapter: () => state.adapter,
}));

import { eraseAccountIdentifierValues } from '../account-identifier-erasure';

const migrations = readCurrentStreamSql(resolve(__dirname, '../../../../migrations/admin/d1'));
interface SqliteStatement {
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): unknown;
}
interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  close(): void;
}
const env = {
  KEY_MANAGER: {
    idFromName: (name: string) => name,
    get: () => ({
      identifierValueHmacsRpc: async (values: string[]) => ({
        keyId: '0123456789abcdef',
        hmacs: values.map((value) => createHmac('sha256', 'test-key').update(value).digest('hex')),
      }),
    }),
  },
} as never;
const SQLITE_MODULE = 'node:sqlite';
const { DatabaseSync } = (await import(/* @vite-ignore */ SQLITE_MODULE)) as {
  DatabaseSync: new (path: string) => SqliteDatabase;
};
let db: SqliteDatabase;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const sql of migrations) db.exec(sql);
  state.adapter = {
    query: async (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params),
    batch: async (statements: Array<{ sql: string; params: unknown[] }>) =>
      statements.map(({ sql, params }) => {
        db.prepare(sql).run(...params);
        return { success: true };
      }),
  };
  for (const [tenant, account] of [
    ['tenant-a', 'user-1'],
    ['tenant-a', 'user-2'],
    ['tenant-b', 'user-1'],
  ]) {
    db.prepare(
      `INSERT INTO mapped_identifiers
         (id, tenant_id, record_kind, scope_name, audience, account_id, identifier_value, created_at, updated_at)
       VALUES (?, ?, 'stored_value', 'store', 'aud', ?, ?, 1, 1)`
    ).run(`stored:${tenant}:store:aud:${account}`, tenant, account, `id-${tenant}-${account}`);
    db.prepare(
      `INSERT INTO mapped_identifiers
         (id, tenant_id, record_kind, scope_name, account_id, identifier_value, created_at, updated_at)
       VALUES (?, ?, 'source_value', 'src', ?, ?, 1, 1)`
    ).run(`source:${tenant}:src:${account}`, tenant, account, `v-${tenant}-${account}`);
  }
});
afterEach(() => db.close());

const remaining = (recordKind: 'stored_value' | 'source_value') =>
  db
    .prepare(
      'SELECT tenant_id, account_id FROM mapped_identifiers WHERE record_kind = ? ORDER BY 1, 2'
    )
    .all(recordKind);

describe('erasing an account with its identifier material', () => {
  it("erases the account's stored identifiers and identifier-source values, and only those", async () => {
    await eraseAccountIdentifierValues(env, { tenantId: 'tenant-a', userId: 'user-1' });
    const expected = [
      { tenant_id: 'tenant-a', account_id: 'user-2' },
      { tenant_id: 'tenant-b', account_id: 'user-1' },
    ];
    expect(remaining('stored_value')).toEqual(expected);
    expect(remaining('source_value')).toEqual(expected);
    // Moved to retired records, as HMACs only: no value, no account.
    const retired = db
      .prepare(
        "SELECT * FROM mapped_identifiers WHERE record_kind = 'retired_hmac' ORDER BY retired_kind"
      )
      .all();
    expect(retired).toHaveLength(2);
    expect(JSON.stringify(retired)).not.toMatch(/id-tenant|v-tenant|user-1/);
    expect(retired.map((row) => (row as { retired_kind: string }).retired_kind)).toEqual([
      'source',
      'stored',
    ]);
  });

  it('is idempotent, and retires each value once', async () => {
    const run = () => eraseAccountIdentifierValues(env, { tenantId: 'tenant-a', userId: 'user-1' });
    await run();
    await run();
    expect(remaining('source_value')).toHaveLength(2);
    expect(
      db.prepare("SELECT * FROM mapped_identifiers WHERE record_kind = 'retired_hmac'").all()
    ).toHaveLength(2);
  });

  it('fails when a statement fails, so the deletion is not reported done', async () => {
    state.adapter = {
      query: async (sql: string) =>
        sql.includes("record_kind = 'stored_value'")
          ? [{ store_name: 's', audience: 'a', identifier: 'x' }]
          : [],
      batch: async () => [{ success: false }],
    };
    await expect(
      eraseAccountIdentifierValues(env, { tenantId: 'tenant-a', userId: 'user-1' })
    ).rejects.toThrow('account_identifier_erasure_failed');
  });
});
