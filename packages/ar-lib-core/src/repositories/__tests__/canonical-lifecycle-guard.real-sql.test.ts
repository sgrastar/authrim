/**
 * The lifecycle guard of the canonical identity repository, on SQLite (D1's engine): a normal
 * update never moves an account or subject out of `deleting` / `deleted`.
 */
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { DatabaseAdapter, ExecuteResult } from '../../db/adapter';
import { CanonicalIdentityRepository } from '../identity';

interface Sqlite {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint };
  };
  close(): void;
}

function openDatabase(): Sqlite {
  return new DatabaseSync(':memory:');
}

function adapterFor(database: Sqlite): DatabaseAdapter {
  return {
    query: async (sql: string, params: unknown[] = []) => database.prepare(sql).all(...params),
    queryOne: async (sql: string, params: unknown[] = []) =>
      database.prepare(sql).get(...params) ?? null,
    execute: async (sql: string, params: unknown[] = []): Promise<ExecuteResult> => ({
      success: true,
      rowsAffected: Number(database.prepare(sql).run(...params).changes),
    }),
    getType: () => 'd1',
  } as unknown as DatabaseAdapter;
}

describe('canonical lifecycle guard', () => {
  let database: Sqlite;
  let repository: CanonicalIdentityRepository;

  beforeEach(() => {
    database = openDatabase();
    database.exec(`
      CREATE TABLE identity_accounts (id TEXT PRIMARY KEY, tenant_id TEXT, lifecycle_state TEXT,
        display_label TEXT, metadata_json TEXT, updated_at INTEGER, deleted_at INTEGER,
        primary_subject_id TEXT);
      CREATE TABLE identity_subjects (id TEXT PRIMARY KEY, tenant_id TEXT, lifecycle_state TEXT,
        display_label TEXT, updated_at INTEGER, deleted_at INTEGER);
      INSERT INTO identity_accounts VALUES
        ('account:live', 'tenant-a', 'active', NULL, NULL, 1, NULL, 'subject:live'),
        ('account:deleting', 'tenant-a', 'deleting', NULL, NULL, 1, 1, NULL),
        ('account:deleted', 'tenant-a', 'deleted', NULL, NULL, 1, 1, 'subject:deleted');
      INSERT INTO identity_subjects VALUES
        ('subject:live', 'tenant-a', 'active', NULL, 1, NULL),
        ('subject:deleted', 'tenant-a', 'deleted', NULL, 1, 1);
    `);
    repository = new CanonicalIdentityRepository(adapterFor(database), 'tenant-a');
  });

  afterEach(() => database.close());

  const account = (id: string) =>
    database
      .prepare('SELECT lifecycle_state, deleted_at FROM identity_accounts WHERE id = ?')
      .get(id) as { lifecycle_state: string; deleted_at: number | null };
  const subject = (id: string) =>
    (
      database.prepare('SELECT lifecycle_state FROM identity_subjects WHERE id = ?').get(id) as {
        lifecycle_state: string;
      }
    ).lifecycle_state;

  it('writes no lifecycle when none is given (the lifecycle service owns it)', async () => {
    database.exec(
      `UPDATE identity_accounts SET lifecycle_state = 'suspended',
         metadata_json = '{"status":"suspended","lifecycle_version_ms":7,"lifecycle_operation_id":"op"}'
       WHERE id = 'account:live'`
    );
    await expect(
      repository.updateAccountRuntimeFields('account:live', { displayLabel: 'x', metadata: {} })
    ).resolves.toBe(true);
    const row = database
      .prepare(
        'SELECT lifecycle_state, display_label, metadata_json FROM identity_accounts WHERE id = ?'
      )
      .get('account:live') as {
      lifecycle_state: string;
      display_label: string;
      metadata_json: string;
    };
    expect(row.lifecycle_state).toBe('suspended');
    expect(row.display_label).toBe('x');
    expect(JSON.parse(row.metadata_json)).toEqual({
      status: 'suspended',
      lifecycle_version_ms: 7,
      lifecycle_operation_id: 'op',
    });
  });

  it('retries a swap lost to a concurrent write, and reports a conflict when it keeps losing', async () => {
    let interfere = 1;
    const base = adapterFor(database);
    const racing = {
      ...base,
      execute: async (sql: string, params: unknown[] = []) => {
        if (interfere > 0 && sql.includes('UPDATE identity_accounts')) {
          interfere -= 1;
          database.exec(`UPDATE identity_accounts SET metadata_json = '{"other":${interfere}}'
                          WHERE id = 'account:live'`);
        }
        return base.execute(sql, params);
      },
    };
    const racingRepository = new CanonicalIdentityRepository(racing, 'tenant-a');
    await expect(
      racingRepository.updateAccountRuntimeFields('account:live', { displayLabel: 'kept' })
    ).resolves.toBe(true);
    expect(
      (
        database
          .prepare('SELECT display_label FROM identity_accounts WHERE id = ?')
          .get('account:live') as { display_label: string }
      ).display_label
    ).toBe('kept');
    interfere = 100;
    await expect(
      racingRepository.updateAccountRuntimeFields('account:live', { displayLabel: 'lost' })
    ).rejects.toThrow('canonical_account_write_conflict');
  });

  it('records the request time, not a version ahead of the clock, on a lifecycle change', async () => {
    const ahead = Date.now() + 1_000_000_000;
    database.exec(
      `UPDATE identity_accounts SET
         metadata_json = '{"status":"active","lifecycle_version_ms":${ahead},"lifecycle_operation_id":"op"}'
       WHERE id = 'account:live'`
    );
    await expect(
      repository.updateAccountRuntimeFields('account:live', {
        lifecycleState: 'deprovisioned',
        requestedAtMs: 300,
      })
    ).resolves.toBe(true);
    const metadata = JSON.parse(
      (
        database
          .prepare('SELECT metadata_json FROM identity_accounts WHERE id = ?')
          .get('account:live') as { metadata_json: string }
      ).metadata_json
    ) as Record<string, number>;
    expect(metadata.lifecycle_version_ms).toBe(ahead + 1);
    // A later administrator request (say at 400) is not outranked by the pushed-ahead version.
    expect(metadata.lifecycle_requested_at_ms).toBe(300);
    // Without one: the time the write was entered, never the version.
    const before = Date.now();
    await repository.updateAccountRuntimeFields('account:live', { lifecycleState: 'active' });
    const again = JSON.parse(
      (
        database
          .prepare('SELECT metadata_json FROM identity_accounts WHERE id = ?')
          .get('account:live') as { metadata_json: string }
      ).metadata_json
    ) as Record<string, number>;
    expect(again.lifecycle_requested_at_ms).toBeGreaterThanOrEqual(before);
    expect(again.lifecycle_requested_at_ms).toBeLessThanOrEqual(Date.now());
  });

  it('updates a live account and subject as before', async () => {
    await expect(
      repository.updateAccountRuntimeFields('account:live', { lifecycleState: 'deprovisioned' })
    ).resolves.toBe(true);
    await expect(repository.transitionAccountLifecycle('account:live', 'active')).resolves.toBe(
      true
    );
    await expect(
      repository.updateSubjectRuntimeFields('subject:live', { lifecycleState: 'deprovisioned' })
    ).resolves.toBe(true);
    expect(account('account:live').lifecycle_state).toBe('active');
    expect(subject('subject:live')).toBe('deprovisioned');
  });

  it('never moves an account being deleted, or deleted, back to another state', async () => {
    for (const id of ['account:deleting', 'account:deleted']) {
      await expect(
        repository.updateAccountRuntimeFields(id, { lifecycleState: 'active' })
      ).resolves.toBe(false);
      await expect(
        repository.updateAccountRuntimeFields(id, {
          lifecycleState: 'active',
          metadata: { k: 'v' },
        })
      ).resolves.toBe(false);
      await expect(repository.transitionAccountLifecycle(id, 'suspended')).resolves.toBe(false);
    }
    expect(account('account:deleting')).toEqual({ lifecycle_state: 'deleting', deleted_at: 1 });
    expect(account('account:deleted')).toEqual({ lifecycle_state: 'deleted', deleted_at: 1 });
  });

  it('never moves a deleted subject back to another state', async () => {
    await expect(
      repository.updateSubjectRuntimeFields('subject:deleted', { lifecycleState: 'active' })
    ).resolves.toBe(false);
    await expect(repository.transitionSubjectLifecycle('subject:deleted', 'active')).resolves.toBe(
      false
    );
    expect(subject('subject:deleted')).toBe('deleted');
  });

  it('refuses to move an account to a deletion state (only the deletion runner does that)', async () => {
    for (const lifecycleState of ['deleting', 'deleted'] as const) {
      await expect(
        repository.updateAccountRuntimeFields('account:live', { lifecycleState })
      ).rejects.toThrow('canonical_account_removal_not_a_runtime_write');
    }
    expect(account('account:live')).toEqual({ lifecycle_state: 'active', deleted_at: null });
  });

  it("still lets a deletion's own move through", async () => {
    await expect(repository.transitionSubjectLifecycle('subject:live', 'deleted')).resolves.toBe(
      true
    );
    expect(subject('subject:live')).toBe('deleted');
  });

  it('keeps a subject another live account shares when one of them is deleted', async () => {
    database.exec(`
      INSERT INTO identity_subjects VALUES ('subject:shared', 'tenant-a', 'active', NULL, 1, NULL);
      INSERT INTO identity_accounts VALUES
        ('account:a', 'tenant-a', 'deleted', NULL, NULL, 1, 1, 'subject:shared'),
        ('account:b', 'tenant-a', 'active', NULL, NULL, 1, NULL, 'subject:shared');
    `);

    await expect(repository.deleteSubjectWithAccount('subject:shared', 'account:a')).resolves.toBe(
      false
    );
    expect(subject('subject:shared')).toBe('active');
    // Once the other account goes too, the subject goes with it.
    database.exec(
      "UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE id = 'account:b'"
    );
    await expect(repository.deleteSubjectWithAccount('subject:shared', 'account:b')).resolves.toBe(
      true
    );
    expect(subject('subject:shared')).toBe('deleted');
    // An unshared subject is deleted with its account.
    await expect(repository.deleteSubjectWithAccount('subject:live', 'account:live')).resolves.toBe(
      true
    );
  });
});

describe('runtime write webhook events', () => {
  it('commits account.updated only with the UPDATE that won its swap', async () => {
    const database = openDatabase();
    database.exec(`
      CREATE TABLE identity_accounts (id TEXT PRIMARY KEY, tenant_id TEXT, lifecycle_state TEXT,
        display_label TEXT, metadata_json TEXT, updated_at INTEGER, deleted_at INTEGER,
        primary_subject_id TEXT, account_type TEXT, user_id TEXT,
        directory_publication_state TEXT, registration_state TEXT);
      CREATE TABLE core_event_outbox (id TEXT PRIMARY KEY, tenant_id TEXT, outbox_kind TEXT,
        topic TEXT, event_type TEXT, subject_type TEXT, subject_id TEXT, status TEXT,
        attempt_count INTEGER, next_attempt_at INTEGER, payload_json TEXT, created_at INTEGER,
        updated_at INTEGER);
      INSERT INTO identity_accounts VALUES ('account:u', 'tenant-a', 'active', NULL, NULL, 1,
        NULL, NULL, 'user', 'u', 'active', 'registered');
    `);
    const base = adapterFor(database);
    let interfere = 1;
    const adapter = {
      ...base,
      batch: async (statements: { sql: string; params: unknown[] }[]) => {
        if (interfere > 0) {
          interfere -= 1;
          database.exec(`UPDATE identity_accounts SET metadata_json = '{"other":1}'`);
        }
        database.exec('BEGIN');
        const results = statements.map((statement) => ({
          success: true,
          rowsAffected: Number(database.prepare(statement.sql).run(...statement.params).changes),
        }));
        database.exec('COMMIT');
        return results;
      },
    };
    const repository = new CanonicalIdentityRepository(adapter, 'tenant-a');
    await expect(
      repository.updateAccountRuntimeFields('account:u', { displayLabel: 'new' })
    ).resolves.toBe(true);
    const events = database.prepare('SELECT event_type FROM core_event_outbox').all();
    expect(events).toEqual([{ event_type: 'account.updated' }]);
    database.close();
  });

  it('rolls the events back when a concurrent commit lands between them and the UPDATE (PostgreSQL)', async () => {
    const database = openDatabase();
    database.exec(`
      CREATE TABLE identity_accounts (id TEXT PRIMARY KEY, tenant_id TEXT, lifecycle_state TEXT,
        display_label TEXT, metadata_json TEXT, updated_at INTEGER, deleted_at INTEGER,
        primary_subject_id TEXT, account_type TEXT, user_id TEXT,
        directory_publication_state TEXT, registration_state TEXT);
      CREATE TABLE core_event_outbox (id TEXT PRIMARY KEY, tenant_id TEXT, outbox_kind TEXT,
        topic TEXT, event_type TEXT, subject_type TEXT, subject_id TEXT, status TEXT,
        attempt_count INTEGER, next_attempt_at INTEGER, payload_json TEXT, created_at INTEGER,
        updated_at INTEGER);
      INSERT INTO identity_accounts VALUES ('account:u', 'tenant-a', 'active', NULL, NULL, 1,
        NULL, NULL, 'user', 'u', 'active', 'registered');
    `);
    const concurrent = `UPDATE identity_accounts SET metadata_json = '{"other":1}'`;
    let interfere = true;
    const adapter = {
      ...adapterFor(database),
      // Read committed: another connection commits after the first statement read the row.
      batch: async (
        statements: { sql: string; params: unknown[]; expectedRowsAffected?: number }[]
      ) => {
        database.exec('BEGIN');
        const results = [];
        for (const [index, statement] of statements.entries()) {
          if (interfere && index === statements.length - 1) database.exec(concurrent);
          const rowsAffected = Number(
            database.prepare(statement.sql).run(...statement.params).changes
          );
          if (
            statement.expectedRowsAffected !== undefined &&
            rowsAffected !== statement.expectedRowsAffected
          ) {
            database.exec('ROLLBACK');
            if (interfere) database.exec(concurrent);
            interfere = false;
            throw new Error('database_batch_rows_affected_mismatch');
          }
          results.push({ success: true, rowsAffected });
        }
        database.exec('COMMIT');
        return results;
      },
    };
    const repository = new CanonicalIdentityRepository(adapter, 'tenant-a');
    await expect(
      repository.updateAccountRuntimeFields('account:u', { displayLabel: 'new' })
    ).resolves.toBe(true);
    expect(database.prepare('SELECT event_type FROM core_event_outbox').all()).toEqual([
      { event_type: 'account.updated' },
    ]);
    database.close();
  });
});
