/**
 * The external-IdP provisioning entrypoint's pending link (K1) on SQLite with the PII schema:
 * the row is written with the account's PII anchor, a replay keeps it, another link holding the
 * provider subject is a conflict, and once the account's PII is frozen for deletion nothing is
 * written. (The PostgreSQL case is in ar-runtime-aws pii-freeze.postgres.test.ts.)
 */
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import type {
  DatabaseAdapter,
  ExecuteResult,
  HealthStatus,
  PreparedStatement,
  TransactionContext,
} from '@authrim/ar-lib-core';
import { CanonicalAccountRemovedError } from '@authrim/ar-lib-core';
import { beforeEach, describe, expect, it } from 'vitest';
import { writeExternalIdentityAuthority } from '../auth-account-provisioning-entrypoint';

/** What these tests use of node:sqlite (whose types this package does not load). */
interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number | bigint };
  };
}

function openDatabase(): TestDatabase {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-return -- node:sqlite is untyped here
  return new DatabaseSync(':memory:');
}

class SqliteAdapter implements DatabaseAdapter {
  constructor(private readonly database: TestDatabase) {}

  async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
    return this.database.prepare(sql).all(...params) as T[];
  }

  async queryOne<T>(sql: string, params: unknown[] = []): Promise<T | null> {
    return (this.database.prepare(sql).get(...params) as T | undefined) ?? null;
  }

  async execute(sql: string, params: unknown[] = []): Promise<ExecuteResult> {
    const result = this.database.prepare(sql).run(...params);
    return { success: true, rowsAffected: Number(result.changes) };
  }

  async transaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T> {
    return fn({
      query: (sql, params) => this.query(sql, params),
      queryOne: (sql, params) => this.queryOne(sql, params),
      execute: (sql, params) => this.execute(sql, params),
    });
  }

  async batch(statements: PreparedStatement[]): Promise<ExecuteResult[]> {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map(({ sql, params }) => {
        const result = this.database.prepare(sql).run(...(params ?? []));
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

const PII_MIGRATIONS = new URL('../../../../migrations/pii/d1/', import.meta.url);
const TENANT = 'tenant-a';
const USER = 'user-a';
const NOW = 1_800_000_000_000;

const identity = (overrides: Record<string, unknown> = {}) => ({
  id: 'external-link-provider-a-user-a',
  providerId: 'provider-a',
  providerUserId: 'provider-user-a',
  providerEmail: 'person@example.com',
  emailVerified: true,
  accessTokenEncrypted: 'encrypted-access-token',
  refreshTokenEncrypted: 'encrypted-refresh-token',
  tokenExpiresAt: 1_800_000_000_000,
  rawClaimsJson: JSON.stringify({ sub: 'provider-user-a' }),
  profileDataEncrypted: 'encrypted-jit-plan',
  ...overrides,
});

describe('external-IdP provisioning link authority (K1, SQLite)', () => {
  let database: TestDatabase;
  let pii: SqliteAdapter;

  const links = () =>
    database
      .prepare(
        `SELECT id, account_id, user_id, provider_id, provider_user_id, provisioning_state
           FROM linked_identities WHERE tenant_id = ? ORDER BY id`
      )
      .all(TENANT);
  const anchor = () =>
    database
      .prepare(
        `SELECT lifecycle_state, version FROM account_pii_records WHERE tenant_id = ? AND user_id = ?`
      )
      .get(TENANT, USER) as { lifecycle_state: string; version: number } | undefined;
  const write = (overrides: Record<string, unknown> = {}) =>
    writeExternalIdentityAuthority({
      tenantPii: pii,
      tenantId: TENANT,
      userId: USER,
      identity: identity(overrides),
    });

  beforeEach(() => {
    database = openDatabase();
    for (const sql of readCurrentStreamSql(PII_MIGRATIONS)) database.exec(sql);
    pii = new SqliteAdapter(database);
  });

  it('writes the pending link with its account id and the account PII anchor', async () => {
    await write();

    expect(links()).toEqual([
      {
        id: 'external-link-provider-a-user-a',
        account_id: 'account:user-a',
        user_id: USER,
        provider_id: 'provider-a',
        provider_user_id: 'provider-user-a',
        provisioning_state: 'pending',
      },
    ]);
    expect(anchor()).toEqual({ lifecycle_state: 'active', version: 1 });
  });

  it('keeps the row on a replay of the same link', async () => {
    await write();
    await write({ providerEmail: 'changed@example.com' });

    expect(links()).toHaveLength(1);
    expect(
      database.prepare(`SELECT provider_email FROM linked_identities`).get() as {
        provider_email: string;
      }
    ).toEqual({ provider_email: 'person@example.com' });
  });

  it('reports a conflict when another link holds the provider subject', async () => {
    await write({ id: 'other-link' });

    await expect(write()).rejects.toThrow('external_idp_identity_authority_conflict');
    expect(links()).toEqual([expect.objectContaining({ id: 'other-link' })]);
  });

  it("writes nothing once the account's PII is frozen for deletion", async () => {
    database
      .prepare(
        `INSERT INTO account_pii_records
           (tenant_id, account_id, user_id, subject_id, lifecycle_state, created_at, updated_at)
         VALUES (?, 'account:user-a', ?, 'subject:user-a', 'erasing', ?, ?)`
      )
      .run(TENANT, USER, NOW, NOW);

    await expect(write()).rejects.toBeInstanceOf(CanonicalAccountRemovedError);
    expect(links()).toEqual([]);
    expect(anchor()).toEqual({ lifecycle_state: 'erasing', version: 1 });
  });
});
