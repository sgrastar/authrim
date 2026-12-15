import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import type {
  DatabaseAdapter,
  ExecuteResult,
  HealthStatus,
  PreparedStatement,
  QueryOptions,
  TransactionContext,
} from '@authrim/ar-lib-core';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CanonicalAccountRemovedError,
  CustomFieldAccountRemovedError,
  executeWithActiveAccountPiiAnchor,
  mutateAccountPiiRecord,
  upsertUserCustomFieldValue,
} from '@authrim/ar-lib-core';
import {
  AccountDeletionHeldError,
  eraseAccountPiiAfterDirectoryRemovalPrepared,
  fenceAccountDeletion,
  hasUnfinishedAccountDeletion,
} from '../account-directory-removal-producer';

type SqliteValue = string | number | bigint | null | Uint8Array;

function values(input: readonly unknown[] = []): SqliteValue[] {
  return input.map((value) => {
    if (
      value === null ||
      typeof value === 'string' ||
      typeof value === 'number' ||
      typeof value === 'bigint' ||
      value instanceof Uint8Array
    ) {
      return value;
    }
    throw new TypeError('unsupported SQLite value');
  });
}

class SqliteAdapter implements DatabaseAdapter {
  constructor(private readonly database: DatabaseSync) {}

  async query<T>(sql: string, params?: unknown[], _options?: QueryOptions): Promise<T[]> {
    return this.database.prepare(sql).all(...values(params)) as T[];
  }

  async queryOne<T>(sql: string, params?: unknown[], _options?: QueryOptions): Promise<T | null> {
    return (this.database.prepare(sql).get(...values(params)) as T | undefined) ?? null;
  }

  async execute(sql: string, params?: unknown[]): Promise<ExecuteResult> {
    const result = this.database.prepare(sql).run(...values(params));
    return { success: true, rowsAffected: Number(result.changes) };
  }

  async transaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T> {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const result = await fn({
        query: (sql, params) => this.query(sql, params),
        queryOne: (sql, params) => this.queryOne(sql, params),
        execute: (sql, params) => this.execute(sql, params),
      });
      this.database.exec('COMMIT');
      return result;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  async batch(statements: PreparedStatement[]): Promise<ExecuteResult[]> {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map(({ sql, params }) => {
        const result = this.database.prepare(sql).run(...values(params));
        return { success: true, rowsAffected: Number(result.changes) };
      });
      this.database.exec('COMMIT');
      return results;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }

  async isHealthy(): Promise<HealthStatus> {
    return { healthy: true, latencyMs: 0, type: 'sqlite-test' };
  }

  getType(): string {
    return 'sqlite-test';
  }

  async close(): Promise<void> {}
}

/** What these tests use of node:sqlite (whose types this package does not load). */
interface FenceDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): unknown;
  };
  close(): void;
}

function openFenceDatabase(): FenceDatabase {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- node:sqlite is untyped here
  return new DatabaseSync(':memory:');
}

describe('account directory removal PII erasure', () => {
  let database: FenceDatabase;
  let adapter: SqliteAdapter;

  beforeEach(() => {
    database = openFenceDatabase();
    database.exec('PRAGMA foreign_keys = ON;');
    for (const sql of readCurrentStreamSql(
      new URL('../../../../migrations/pii/d1/', import.meta.url)
    )) {
      database.exec(sql);
    }
    database.exec(`
      CREATE TABLE identity_accounts (id TEXT PRIMARY KEY, tenant_id TEXT, user_id TEXT,
        account_type TEXT, registration_state TEXT, lifecycle_state TEXT,
        directory_publication_state TEXT, custom_fields_json TEXT DEFAULT '{}',
        version INTEGER DEFAULT 1);
      INSERT INTO identity_accounts VALUES
        ('account:user-a', 'tenant-a', 'user-a', 'user', 'registered', 'active', 'active',
         '{"department":{"value":"Sales","type":"string"}}', 1),
        ('account:user-a-b', 'tenant-b', 'user-a', 'user', 'registered', 'active', 'active',
         '{"department":{"value":"Other","type":"string"}}', 1);
      INSERT INTO account_pii_records (
        tenant_id, account_id, user_id, subject_id, lifecycle_state,
        email, claims_json, custom_attributes_json, version, created_at, updated_at
      ) VALUES
        ('tenant-a', 'account:user-a', 'user-a', 'subject:user-a', 'active',
         'before@example.com', '{}', '{}', 1, 1, 1),
        ('tenant-b', 'account:user-a', 'user-a', 'subject:user-a', 'active',
         'other@example.com', '{}', '{}', 1, 1, 1),
        ('tenant-b', 'account:user-b', 'user-b', 'subject:user-b', 'active',
         'b@example.com', '{}', '{}', 1, 1, 1);
      INSERT INTO pii_erasure_tombstones (
        tenant_id, erasure_kind, record_id, user_id, anonymized_user_id, created_at, updated_at
      ) VALUES
        ('tenant-a', 'anonymization_map', 'user-a', 'user-a', 'anon-a', 1, 1),
        ('tenant-b', 'anonymization_map', 'user-b', 'user-b', 'anon-b', 1, 1),
        ('tenant-b', 'anonymization_map', 'user-a', 'user-a', 'anon-a2', 1, 1);
      INSERT INTO subject_identifiers (
        id, tenant_id, identifier_kind, account_id, user_id, subject_id, client_id, sector_identifier,
        identifier_type, identifier_value, created_at, updated_at
      ) VALUES
        ('pairwise-a', 'tenant-a', 'pairwise', 'account:user-a', 'user-a', 'user-a', 'client-1', 'example.com', 'pairwise_sub', 'pw-1', 1, 1),
        ('pairwise-b', 'tenant-b', 'pairwise', 'account:user-b', 'user-b', 'user-b', 'client-1', 'example.com', 'pairwise_sub', 'pw-2', 1, 1),
        ('subject-a', 'tenant-a', 'outbound', 'account:user-a', 'user-a', 'user-a', 'client-1', NULL, 'oidc_sub', 'sub-1', 1, 1),
        ('subject-b', 'tenant-b', 'outbound', 'account:user-b', 'user-b', 'user-b', 'client-1', NULL, 'oidc_sub', 'sub-2', 1, 1);
      INSERT INTO screen_responses (
        id, tenant_id, account_id, user_id, screen_id, screen_key, answers_json, created_at, updated_at
      ) VALUES
        ('response-a', 'tenant-a', 'account:user-a', 'user-a', 'screen-1', 'survey', '{"plan":"pro"}', 1, 1),
        ('response-a-other-tenant', 'tenant-b', 'account:user-a', 'user-a', 'screen-1', 'survey', '{}', 1, 1),
        ('response-b', 'tenant-b', 'account:user-b', 'user-b', 'screen-1', 'survey', '{}', 1, 1);
    `);
    adapter = new SqliteAdapter(database);
  });

  afterEach(() => database.close());

  it('fences the erased account: no PII value is written back for it', async () => {
    await eraseAccountPiiAfterDirectoryRemovalPrepared(
      adapter,
      { tenantId: 'tenant-a', userId: 'user-a', core: adapter },
      100
    );
    // CAS anchor refuses repository mutations once erased.
    await expect(
      mutateAccountPiiRecord(adapter, {
        tenantId: 'tenant-a',
        userId: 'user-a',
        setFields: { email: 'again@example.com' },
      })
    ).rejects.toBeInstanceOf(CanonicalAccountRemovedError);
    await expect(
      executeWithActiveAccountPiiAnchor(adapter, { tenantId: 'tenant-a', userId: 'user-a' }, [
        {
          sql: `INSERT INTO linked_identities (id, tenant_id, account_id, user_id, provider_id, provider_user_id, linked_at)
                  VALUES ('li-new', 'tenant-a', 'account:user-a', 'user-a', 'google', 'sub', 2)`,
          params: [],
        },
      ])
    ).rejects.toThrow(/account_pii_erasure_mutation_blocked/u);
    // Once the deleted anchor row is purged after snapshot retention, composite foreign keys on
    // child tables also block direct writes.
    database.exec(
      "DELETE FROM account_pii_records WHERE tenant_id = 'tenant-a' AND user_id = 'user-a' AND lifecycle_state = 'deleted'"
    );
    const fkBlocked = /FOREIGN KEY constraint failed/u;
    expect(() =>
      database.exec(
        "INSERT INTO linked_identities (id, tenant_id, account_id, user_id, provider_id, provider_user_id, linked_at) VALUES ('li-new', 'tenant-a', 'account:user-a', 'user-a', 'google', 'sub', 2)"
      )
    ).toThrow(fkBlocked);
    expect(() =>
      database.exec(`INSERT INTO screen_responses
        (id, tenant_id, account_id, user_id, screen_id, screen_key, answers_json, created_at, updated_at)
        VALUES ('response-new', 'tenant-a', 'account:user-a', 'user-a', 'screen-1', 'survey', '{}', 2, 2)`)
    ).toThrow(fkBlocked);
    expect(() =>
      database.exec(
        "INSERT INTO subject_identifiers (id, tenant_id, identifier_kind, account_id, user_id, subject_id, sector_identifier, identifier_type, identifier_value, created_at, updated_at) VALUES ('pw-new', 'tenant-a', 'pairwise', 'account:user-a', 'user-a', 'user-a', 'example.com', 'pairwise_sub', 'pw-3', 2, 2)"
      )
    ).toThrow(fkBlocked);
    // Other accounts/tenants are not fenced.
    database.exec("DELETE FROM screen_responses WHERE tenant_id = 'tenant-b'");
    database.exec(
      "INSERT INTO linked_identities (id, tenant_id, account_id, user_id, provider_id, provider_user_id, linked_at) VALUES ('li-other', 'tenant-b', 'account:user-a', 'user-a', 'google', 'sub-other', 2)"
    );
    // A retried erasure keeps its marker.
    await eraseAccountPiiAfterDirectoryRemovalPrepared(
      adapter,
      { tenantId: 'tenant-a', userId: 'user-a', core: adapter },
      101
    );
    expect(
      database
        .prepare(
          "SELECT tenant_id, user_id, created_at FROM pii_erasure_tombstones WHERE erasure_kind = 'account_marker'"
        )
        .all()
    ).toEqual([{ tenant_id: 'tenant-a', user_id: 'user-a', created_at: 100 }]);
  });

  it('erases identifier change values named by the user id as by the account id', async () => {
    // Self-service and SCIM name the account by its user id; others by its account id.
    database.exec(`
      INSERT INTO pii_identity_operations
        (operation_id, tenant_id, operation_kind, account_id, user_id, state, raw_payload_json, raw_values_erased_at, created_at, updated_at)
      VALUES ('ch-user', 'tenant-a', 'identifier_challenge', 'user-a', 'user-a', 'pending', '"next@example.com"', NULL, 1, 1),
             ('ch-account', 'tenant-a', 'identifier_challenge', 'account:user-a', 'user-a', 'pending', '"x@example.com"', NULL, 1, 1),
             ('ch-other', 'tenant-a', 'identifier_challenge', 'user-b', 'user-b', 'pending', '"b@example.com"', NULL, 1, 1);
    `);
    await eraseAccountPiiAfterDirectoryRemovalPrepared(
      adapter,
      { tenantId: 'tenant-a', userId: 'user-a', core: adapter },
      100
    );
    expect(
      database
        .prepare(
          "SELECT operation_id AS id, raw_payload_json AS normalized_value_json FROM pii_identity_operations WHERE operation_kind = 'identifier_challenge' ORDER BY operation_id"
        )
        .all()
    ).toEqual([
      // The neutralisation table (spec S6 PR 2a §4): the raw value is SQL NULL, not JSON null.
      { id: 'ch-account', normalized_value_json: null },
      { id: 'ch-other', normalized_value_json: '"b@example.com"' },
      { id: 'ch-user', normalized_value_json: null },
    ]);
  });

  it("removes the account's custom attributes from its core database", async () => {
    await eraseAccountPiiAfterDirectoryRemovalPrepared(
      adapter,
      { tenantId: 'tenant-a', userId: 'user-a', core: adapter },
      100
    );
    expect(
      database
        .prepare(
          "SELECT tenant_id, user_id FROM identity_accounts WHERE custom_fields_json != '{}' ORDER BY tenant_id"
        )
        .all()
    ).toEqual([{ tenant_id: 'tenant-b', user_id: 'user-a' }]);
  });

  it('does not erase PII if its deletion snapshot cannot be persisted', async () => {
    database.exec(`CREATE TRIGGER block_snapshot_write BEFORE UPDATE OF webhook_snapshot_json ON account_pii_records
      BEGIN SELECT RAISE(ABORT, 'snapshot_storage_unavailable'); END;`);
    await expect(
      eraseAccountPiiAfterDirectoryRemovalPrepared(
        adapter,
        { tenantId: 'tenant-a', userId: 'user-a', core: adapter },
        100
      )
    ).rejects.toThrow();
    expect(
      database
        .prepare(
          "SELECT email FROM account_pii_records WHERE tenant_id = 'tenant-a' AND user_id = 'user-a'"
        )
        .get()
    ).toEqual({
      email: 'before@example.com',
    });
  });

  it('deletes both identifier models only for the requested tenant and user', async () => {
    await eraseAccountPiiAfterDirectoryRemovalPrepared(
      adapter,
      { tenantId: 'tenant-a', userId: 'user-a', core: adapter },
      100
    );
    const snapshotRow = database
      .prepare(
        "SELECT email, webhook_snapshot_json FROM account_pii_records WHERE tenant_id = 'tenant-a' AND user_id = 'user-a'"
      )
      .get() as { email: string | null; webhook_snapshot_json: string };
    const snapshots = Object.values(
      JSON.parse(snapshotRow.webhook_snapshot_json) as Record<string, { email_before_json: string }>
    );
    expect(snapshots[0]?.email_before_json).toBe('"before@example.com"');
    expect(snapshotRow.email).toBeNull();
    expect(
      database
        .prepare(
          "SELECT id FROM subject_identifiers WHERE identifier_kind = 'outbound' ORDER BY id"
        )
        .all()
    ).toEqual([{ id: 'subject-b' }]);
    expect(
      database
        .prepare(
          "SELECT id FROM subject_identifiers WHERE identifier_kind = 'pairwise' ORDER BY id"
        )
        .all()
    ).toEqual([{ id: 'pairwise-b' }]);
    // The audit pseudonym: the unified event log's records of the user no longer lead to it.
    expect(
      database
        .prepare(
          "SELECT tenant_id, user_id FROM pii_erasure_tombstones WHERE erasure_kind = 'anonymization_map' ORDER BY tenant_id, user_id"
        )
        .all()
    ).toEqual([
      { tenant_id: 'tenant-b', user_id: 'user-a' },
      { tenant_id: 'tenant-b', user_id: 'user-b' },
    ]);
    // What the person answered to login screens goes with them.
    expect(await adapter.query('SELECT id FROM screen_responses ORDER BY id')).toEqual([
      { id: 'response-a-other-tenant' },
      { id: 'response-b' },
    ]);

    await eraseAccountPiiAfterDirectoryRemovalPrepared(
      adapter,
      { tenantId: 'tenant-a', userId: 'user-b', core: adapter },
      101
    );
    expect(
      database
        .prepare(
          "SELECT id FROM subject_identifiers WHERE identifier_kind = 'outbound' ORDER BY id"
        )
        .all()
    ).toEqual([{ id: 'subject-b' }]);
    expect(
      database
        .prepare(
          "SELECT id FROM subject_identifiers WHERE identifier_kind = 'pairwise' ORDER BY id"
        )
        .all()
    ).toEqual([{ id: 'pairwise-b' }]);
  });
});

/** The governance writes run only on D1 or PostgreSQL; SQLite here is D1's engine. */
class D1LikeAdapter extends SqliteAdapter {
  getType(): string {
    return 'd1';
  }
}

describe('account deletion fence', () => {
  let database: FenceDatabase;
  let adapter: D1LikeAdapter;

  beforeEach(() => {
    database = openFenceDatabase();
    for (const sql of readCurrentStreamSql(
      new URL('../../../../migrations/core/d1/', import.meta.url)
    )) {
      database.exec(sql);
    }
    database.exec(`
      INSERT INTO identity_accounts (
        id, tenant_id, user_id, account_type, registration_state, lifecycle_state,
        directory_publication_state, custom_fields_json, version, created_at, updated_at
      ) VALUES (
        'account:user-a', 'tenant-a', 'user-a', 'user',
        'registered', 'active', 'active', '{}', 1, 1, 1
      );
    `);
    adapter = new D1LikeAdapter(database);
  });

  afterEach(() => database.close());

  const lifecycle = () =>
    (
      database
        .prepare("SELECT lifecycle_state FROM identity_accounts WHERE id = 'account:user-a'")
        .get() as { lifecycle_state: string }
    ).lifecycle_state;

  it('moves the account to deleting before anything is erased, and again on a retry', async () => {
    await fenceAccountDeletion(adapter, { tenantId: 'tenant-a', userId: 'user-a' });
    expect(lifecycle()).toBe('deleting');
    await fenceAccountDeletion(adapter, { tenantId: 'tenant-a', userId: 'user-a' });
    expect(lifecycle()).toBe('deleting');
  });

  it('stops at a hold placed after the deletion checked for one', async () => {
    database.exec(`INSERT INTO legal_holds (
      id, tenant_id, subject_type, subject_id, state, reason_code, created_by, created_at, updated_at
    ) VALUES ('hold-1', 'tenant-a', 'account', 'account:user-a', 'active', 'support_case', 'admin-1', 1, 1)`);
    await expect(
      fenceAccountDeletion(adapter, { tenantId: 'tenant-a', userId: 'user-a' })
    ).rejects.toBeInstanceOf(AccountDeletionHeldError);
    expect(lifecycle()).toBe('active');
  });

  it('has nothing to fence for a deleted account or one that is not there', async () => {
    database.exec("UPDATE identity_accounts SET lifecycle_state = 'deleted'");
    await fenceAccountDeletion(adapter, { tenantId: 'tenant-a', userId: 'user-a' });
    expect(lifecycle()).toBe('deleted');
    await fenceAccountDeletion(adapter, { tenantId: 'tenant-a', userId: 'user-missing' });
  });

  it('writes no custom attribute of an account being deleted, or deleted', async () => {
    const write = (fieldValue: string) =>
      upsertUserCustomFieldValue({
        adapter,
        tenantId: 'tenant-a',
        userId: 'user-a',
        fieldName: 'department',
        fieldValue,
        fieldType: 'string',
      });
    const value = () => {
      const row = database
        .prepare('SELECT custom_fields_json FROM identity_accounts WHERE user_id = ?')
        .get('user-a') as { custom_fields_json: string } | undefined;
      if (!row || row.custom_fields_json === '{}') return undefined;
      const parsed = JSON.parse(row.custom_fields_json) as Record<string, { value: string }>;
      return parsed.department ? { field_value: parsed.department.value } : undefined;
    };

    await write('Sales');
    await write('Ops');
    expect(value()).toEqual({ field_value: 'Ops' });
    for (const removed of ['deleting', 'deleted']) {
      database.exec(`UPDATE identity_accounts SET lifecycle_state = '${removed}'`);
      await expect(write('Again')).rejects.toBeInstanceOf(CustomFieldAccountRemovedError);
      expect(value()).toEqual({ field_value: 'Ops' });
      // Nor a new one, once its fields were cleared.
      database.exec("UPDATE identity_accounts SET custom_fields_json = '{}'");
      await expect(write('Again')).rejects.toBeInstanceOf(CustomFieldAccountRemovedError);
      expect(value()).toBeUndefined();
      database.exec(
        `UPDATE identity_accounts SET custom_fields_json = '{"department":{"value":"Ops","type":"string"}}'`
      );
    }
  });

  it('tells a deletion that stopped before its directory removal became pending', async () => {
    const unfinished = () =>
      hasUnfinishedAccountDeletion(adapter, { tenantId: 'tenant-a', userId: 'user-a' });
    await expect(unfinished()).resolves.toBe(false);
    database.exec(`INSERT INTO core_event_outbox (
      id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id, status, created_at, updated_at
    ) VALUES ('o-1', 'tenant-a', 'account_routing', 'account.routing', 'account_deleted', 'account', 'account:user-a', 'prepared', 1, 1)`);
    await expect(unfinished()).resolves.toBe(true);
    await expect(
      hasUnfinishedAccountDeletion(adapter, { tenantId: 'tenant-b', userId: 'user-a' })
    ).resolves.toBe(false);
    database.exec("UPDATE core_event_outbox SET status = 'pending' WHERE id = 'o-1'");
    await expect(unfinished()).resolves.toBe(false);
  });
});
