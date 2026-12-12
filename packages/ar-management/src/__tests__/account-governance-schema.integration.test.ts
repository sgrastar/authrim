import { resolve } from 'node:path';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  type DatabaseAdapter,
  createAccountLegalHold,
  putAccountSupportContext,
  releaseAccountLegalHold,
  transitionCanonicalAccountDeletion,
} from '@authrim/ar-lib-core';
import { validateAccountSupportContext } from '../admin-account-governance';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

function sqliteAdapter(database: DatabaseSync): DatabaseAdapter {
  const execute = async (sql: string, params: unknown[] = []) => {
    const result = database.prepare(sql).run(...(params as Array<string | number | null>));
    const changes = Number(result.changes);
    return { success: true, rowsAffected: changes, meta: { changes } };
  };
  return {
    getType: () => 'd1',
    query: async <T>(sql: string, params: unknown[] = []) =>
      database.prepare(sql).all(...(params as Array<string | number | null>)) as T[],
    queryOne: async <T>(sql: string, params: unknown[] = []) =>
      (database.prepare(sql).get(...(params as Array<string | number | null>)) as T | undefined) ??
      null,
    execute,
    batch: async (statements: Parameters<DatabaseAdapter['batch']>[0]) => {
      database.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const statement of statements) {
          results.push(await execute(statement.sql, statement.params));
        }
        database.exec('COMMIT');
        return results;
      } catch (error) {
        if (database.isTransaction) database.exec('ROLLBACK');
        throw error;
      }
    },
  } as unknown as DatabaseAdapter;
}

describe('account governance schema', () => {
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    database.exec('PRAGMA foreign_keys = ON');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/core/d1'))) {
      database.exec(sql);
    }
    database.exec(
      `INSERT INTO identity_accounts (
         id, tenant_id, account_type, lifecycle_state, user_id, created_at, updated_at
       ) VALUES
         ('account-a', 'tenant-a', 'person', 'active', 'user-a', 100, 100),
         ('account-b', 'tenant-b', 'person', 'active', 'user-b', 100, 100);`
    );
  });

  afterEach(() => database.close());

  it('backfills and provisions the bounded default Lookup retention policy', () => {
    const defaultTenant = database
      .prepare(`SELECT lookup_retention_policy_json FROM tenants WHERE id = 'default'`)
      .get() as { lookup_retention_policy_json: string };
    expect(JSON.parse(defaultTenant.lookup_retention_policy_json)).toMatchObject({
      retention_days: 180,
      policy_generation: 1,
      updated_by: 'migration:051',
    });
    const defaultOutbox = database
      .prepare(
        `SELECT status, sequence_number AS policy_generation, payload_json
           FROM core_event_outbox
          WHERE tenant_id = 'default' AND outbox_kind = 'lookup_retention_projection'`
      )
      .get() as { status: string; policy_generation: number; payload_json: string };
    expect(defaultOutbox).toMatchObject({ status: 'pending', policy_generation: 1 });
    expect(JSON.parse(defaultOutbox.payload_json)).toMatchObject({
      policy_generation: 1,
      retention_days: 180,
    });

    database.exec(
      `INSERT INTO tenants (
         id, tenant_code, tenant_key, name, created_at, updated_at
       ) VALUES ('tenant-new', 'tenant-new', 'tenant-key-new', 'Tenant New', 200, 200)`
    );
    const newTenant = database
      .prepare(`SELECT lookup_retention_policy_json FROM tenants WHERE id = 'tenant-new'`)
      .get() as { lookup_retention_policy_json: string };
    expect(JSON.parse(newTenant.lookup_retention_policy_json)).toEqual({
      retention_days: 180,
      policy_generation: 1,
    });
  });

  it('enforces tenant ownership and optimistic support-context versions', async () => {
    const adapter = sqliteAdapter(database);
    const context = JSON.stringify({
      schema_version: 1,
      summary: 'Recovery assistance requested.',
      external_references: [{ system: 'zendesk', kind: 'ticket', reference: '12345' }],
    });
    await expect(
      putAccountSupportContext(adapter, {
        tenantId: 'tenant-a',
        accountId: 'account-b',
        actor: 'admin-a',
        expectedVersion: 0,
        contextJson: context,
        now: 101,
      })
    ).resolves.toMatchObject({ rowsAffected: 0 });

    await expect(
      putAccountSupportContext(adapter, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        actor: 'admin-a',
        expectedVersion: 0,
        contextJson: context,
        now: 101,
      })
    ).resolves.toMatchObject({ rowsAffected: 1 });
    await expect(
      putAccountSupportContext(adapter, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        actor: 'admin-b',
        expectedVersion: 2,
        contextJson: context,
        now: 102,
      })
    ).resolves.toMatchObject({ rowsAffected: 0 });
    await expect(
      putAccountSupportContext(adapter, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        actor: 'admin-b',
        expectedVersion: 1,
        contextJson: context,
        now: 102,
      })
    ).resolves.toMatchObject({ rowsAffected: 1 });
    expect(
      database
        .prepare(
          `SELECT support_context_version AS version, support_context_updated_by AS updated_by
             FROM identity_accounts
            WHERE tenant_id = 'tenant-a' AND id = 'account-a'`
        )
        .get()
    ).toEqual({ version: 2, updated_by: 'admin-b' });
  });

  it('keeps an active hold fail-closed until an audited terminal transition', async () => {
    const adapter = sqliteAdapter(database);
    const created = await createAccountLegalHold(adapter, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      holdId: 'hold-a',
      eventId: 'event-a-1',
      operationId: 'op-hold-a-1',
      actor: 'admin-a',
      reasonCode: 'litigation',
      caseReference: null,
      expiresAt: null,
      now: 100,
    });
    expect(created.every((r) => r.rowsAffected === 1)).toBe(true);

    // Partial unique index prevents a second active hold on the same account.
    expect(() =>
      database.exec(
        `INSERT INTO legal_holds (
           id, tenant_id, subject_type, subject_id, state, reason_code, version,
           created_by, created_at, updated_at
         ) VALUES (
           'hold-a-dup', 'tenant-a', 'account', 'account-a', 'active', 'litigation', 1,
           'admin-a', 101, 101
         )`
      )
    ).toThrow(/UNIQUE constraint failed/u);

    // Account deletion is refused while the hold is active.
    await expect(
      transitionCanonicalAccountDeletion(adapter, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        state: 'deleting',
        now: 150,
      })
    ).resolves.toBe(false);

    const released = await releaseAccountLegalHold(adapter, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      holdId: 'hold-a',
      eventId: 'event-a-2',
      operationId: 'op-hold-a-2',
      actor: 'admin-b',
      reasonCode: 'case_closed',
      expectedVersion: 1,
      now: 200,
    });
    expect(released.every((r) => r.rowsAffected === 1)).toBe(true);

    // Releasing an already released hold matches 0 rows (forward-only transition).
    const doubleRelease = await releaseAccountLegalHold(adapter, {
      tenantId: 'tenant-a',
      accountId: 'account-a',
      holdId: 'hold-a',
      eventId: 'event-a-3',
      operationId: 'op-hold-a-3',
      actor: 'admin-b',
      reasonCode: 'rewritten',
      expectedVersion: 2,
      now: 201,
    });
    expect(doubleRelease[0]?.rowsAffected).toBe(0);

    await expect(
      transitionCanonicalAccountDeletion(adapter, {
        tenantId: 'tenant-a',
        accountId: 'account-a',
        state: 'deleted',
        now: 210,
      })
    ).resolves.toBe(true);
    expect(
      database.prepare(`SELECT state, version FROM legal_holds WHERE id = 'hold-a'`).get()
    ).toEqual({ state: 'released', version: 2 });
  });
});

describe('account support context validation', () => {
  it('accepts bounded support references without treating the resource as an arbitrary metadata bag', () => {
    expect(
      validateAccountSupportContext({
        schema_version: 1,
        summary: 'Customer requested account recovery help.',
        external_references: [{ system: 'zendesk', kind: 'ticket', reference: 'ZD-12345' }],
      })
    ).toEqual({
      schema_version: 1,
      summary: 'Customer requested account recovery help.',
      external_references: [{ system: 'zendesk', kind: 'ticket', reference: 'ZD-12345' }],
    });
  });

  it.each([
    { schema_version: 1, arbitrary: 'value' },
    { schema_version: 2, external_references: [] },
    {
      schema_version: 1,
      external_references: [{ system: 'https://example.com', kind: 'ticket', reference: '1' }],
    },
    {
      schema_version: 1,
      external_references: [
        { system: 'zendesk', kind: 'ticket', reference: 'same' },
        { system: 'zendesk', kind: 'ticket', reference: 'same' },
      ],
    },
  ])('rejects invalid or unbounded shapes', (value) => {
    expect(validateAccountSupportContext(value)).toBeNull();
  });
});
