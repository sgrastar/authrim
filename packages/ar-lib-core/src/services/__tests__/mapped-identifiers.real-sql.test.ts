// The runtime's identifier readers against the real Admin schema (the current D1 migration
// stream): stored identifiers and source values are read from the rows the Admin API's imports
// write (`mapped_identifiers`), bound to the tenant, the name, the audience and the account.
import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';

import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  createIdentifierExceptionReader,
  createIdentifierSourceReader,
  createStoredIdentifierLookup,
} from '../mapped-identifiers';

let db: DatabaseSync;

const adapter = {
  async query<T>(sql: string, params: unknown[] = []) {
    return db.prepare(sql).all(...(params as SQLInputValue[])) as T[];
  },
  async queryOne<T>(sql: string, params: unknown[] = []) {
    return (db.prepare(sql).get(...(params as SQLInputValue[])) as T | undefined) ?? null;
  },
};

function insert(row: {
  id: string;
  tenant: string;
  kind: 'stored_value' | 'source_value' | 'exception';
  scope: string;
  audience?: string | null;
  account: string;
  value?: string | null;
  action?: 'salt' | 'block' | null;
  salt?: string | null;
}): void {
  db.prepare(
    `INSERT INTO mapped_identifiers
       (id, tenant_id, record_kind, scope_name, audience, account_id, identifier_value,
        exception_action, salt_name, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 1)`
  ).run(
    row.id,
    row.tenant,
    row.kind,
    row.scope,
    row.audience ?? null,
    row.account,
    row.value ?? null,
    row.action ?? null,
    row.salt ?? null
  );
}

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for (const sql of readCurrentStreamSql(
    new URL('../../../../../migrations/admin/d1/', import.meta.url)
  ))
    db.exec(sql);
  insert({
    id: 's1',
    tenant: 'tenant-a',
    kind: 'stored_value',
    scope: 'kept',
    audience: 'https://sp',
    account: 'acct-1',
    value: 'KEPT-1',
  });
  insert({
    id: 's2',
    tenant: 'tenant-b',
    kind: 'stored_value',
    scope: 'kept',
    audience: 'https://sp',
    account: 'acct-1',
    value: 'OTHER-TENANT',
  });
  insert({
    id: 'v1',
    tenant: 'tenant-a',
    kind: 'source_value',
    scope: 'staff',
    account: 'acct-1',
    value: 'E-1001',
  });
  insert({
    id: 'e1',
    tenant: 'tenant-a',
    kind: 'exception',
    scope: 'list',
    audience: '*',
    account: 'acct-1',
    action: 'block',
  });
});

afterEach(() => db.close());

describe('identifier readers on the Admin schema', () => {
  it('has no table of the names used before the tables were consolidated', () => {
    const names = db
      .prepare(`SELECT name FROM sqlite_master WHERE type = 'table'`)
      .all()
      .map((row) => (row as { name: string }).name);
    expect(names).toContain('mapped_identifiers');
    expect(names).not.toContain('mapped_identifier_values');
    expect(names).not.toContain('identifier_source_values');
  });

  it('reads a stored identifier by tenant, store, audience and account only', async () => {
    const lookup = createStoredIdentifierLookup(adapter, 'tenant-a');
    await expect(lookup('kept', 'https://sp', 'acct-1')).resolves.toBe('KEPT-1');
    await expect(lookup('kept', 'https://other', 'acct-1')).resolves.toBeNull();
    await expect(lookup('kept', 'https://sp', 'acct-2')).resolves.toBeNull();
    await expect(lookup('other', 'https://sp', 'acct-1')).resolves.toBeNull();
    // A source value of the same name is never taken for a stored identifier.
    await expect(lookup('staff', 'https://sp', 'acct-1')).resolves.toBeNull();
    await expect(
      createStoredIdentifierLookup(adapter, 'tenant-b')('kept', 'https://sp', 'acct-1')
    ).resolves.toBe('OTHER-TENANT');
  });

  it('reads a source value by tenant, source and account only', async () => {
    const read = createIdentifierSourceReader(adapter, 'tenant-a');
    await expect(read('staff', 'acct-1')).resolves.toBe('E-1001');
    await expect(read('staff', 'acct-2')).resolves.toBeNull();
    await expect(read('kept', 'acct-1')).resolves.toBeNull();
    await expect(
      createIdentifierSourceReader(adapter, 'tenant-b')('staff', 'acct-1')
    ).resolves.toBeNull();
  });

  it('reads an exception list from the same table', async () => {
    const read = createIdentifierExceptionReader(adapter, 'tenant-a');
    await expect(read('list', 'acct-1', 'client-a')).resolves.toEqual({ action: 'block' });
    await expect(read('list', 'acct-2', 'client-a')).resolves.toEqual({ action: 'default' });
  });
});
