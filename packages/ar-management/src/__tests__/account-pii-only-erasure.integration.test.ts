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
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  eraseRetainedAccountPii,
  findPiiOnlyErasureBlocker,
  redactEarlierWebhookEmailSnapshots,
} from '../account-pii-only-erasure';

/** What these tests use of node:sqlite (whose types this package does not load). */
interface TestDatabase {
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number | bigint };
  };
  close(): void;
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
const NOW = 1_800_000_000_000;
const NOW_SECONDS = 1_800_000_000;
const ACCOUNT = { tenantId: 'tenant-a', userId: 'user-a' };

describe('PII-only deletion erasure', () => {
  let pii: TestDatabase;
  let core: TestDatabase;

  beforeEach(() => {
    pii = openDatabase();
    for (const sql of readCurrentStreamSql(PII_MIGRATIONS)) {
      pii.exec(sql);
    }
    const userASnapshots = JSON.stringify({
      'evt-a': {
        account_id: 'account:user-a',
        event_type: 'account.email.changed',
        registration_state: 'registered',
        email_before_json: '"old@example.com"',
        email_after_json: '"a@example.com"',
        created_at: 1,
        expires_at: 9999999999999,
      },
      'evt-removed': {
        account_id: 'account:user-a',
        event_type: 'account.email.changed',
        registration_state: 'registered',
        email_before_json: '"a@example.com"',
        email_after_json: 'null',
        created_at: 2,
        expires_at: 9999999999999,
      },
    });
    const userBSnapshots = JSON.stringify({
      'evt-b': {
        account_id: 'account:user-b',
        event_type: 'account.email.changed',
        registration_state: 'registered',
        email_before_json: '"b0@example.com"',
        email_after_json: '"b@example.com"',
        created_at: 1,
        expires_at: 9999999999999,
      },
    });
    pii
      .prepare(
        `INSERT INTO account_pii_records (
           tenant_id, account_id, user_id, subject_id, lifecycle_state,
           email, display_name, claims_json, custom_attributes_json, webhook_snapshot_json,
           version, created_at, updated_at
         ) VALUES
           ('tenant-a', 'account:user-a', 'user-a', 'subject:user-a', 'active',
            'a@example.com', 'Ann', '{"nickname":"new"}', '{"passport":"P123"}', ?, 1, 1, 1),
           ('tenant-a', 'account:user-b', 'user-b', 'subject:user-b', 'active',
            'b@example.com', NULL, '{}', '{}', ?, 1, 1, 1),
           ('tenant-b', 'account:user-a', 'user-a', 'subject:user-a', 'active',
            't@example.com', NULL, '{}', '{}', NULL, 1, 1, 1)`
      )
      .run(userASnapshots, userBSnapshots);
    pii.exec(`
      INSERT INTO linked_identities
        (id, tenant_id, account_id, user_id, provider_id, provider_user_id, provider_email,
         provider_name, raw_attributes, raw_claims, profile_data, access_token_encrypted,
         refresh_token_encrypted, token_expires_at, linked_at, updated_at)
      VALUES
        ('li-a', 'tenant-a', 'account:user-a', 'user-a', 'google', 'sub-a', 'a@gmail.com', 'Ann',
         '{"x":1}', '{"email":"a@gmail.com"}', '{"name":"Ann"}', 'enc-token', 'enc-refresh', 99, 1, 1),
        ('li-b', 'tenant-a', 'account:user-b', 'user-b', 'google', 'sub-b', 'b@gmail.com', 'Bob',
         NULL, NULL, NULL, NULL, NULL, NULL, 1, 1);
      INSERT INTO pii_identity_operations
        (operation_id, tenant_id, operation_kind, account_id, user_id, state, created_at, updated_at)
      VALUES
        ('op-done', 'tenant-a', 'identifier_replacement', 'user-a', 'user-a', 'completed', 1, 1),
        ('op-prefixed', 'tenant-a', 'identifier_replacement', 'account:user-a', 'user-a', 'canceled', 1, 1),
        ('op-other', 'tenant-a', 'identifier_replacement', 'user-b', 'user-b', 'completed', 1, 1);
      INSERT INTO pii_audit_events
        (id, tenant_id, event_kind, operation_id, account_id, user_id, actor_user_id,
         old_value_json, new_value_json, old_value_sha256, new_value_sha256,
         normalization_version, authority_evidence_json, verification_evidence_json,
         raw_values_erased_at, created_at)
      VALUES
        ('hist-done', 'tenant-a', 'identifier_replacement', 'op-done', 'user-a', 'user-a', 'user-a',
         '"old@example.com"', '"a@example.com"', '${'1'.repeat(64)}', '${'2'.repeat(64)}',
         1, '{}', '{}', NULL, 1),
        ('hist-prefixed', 'tenant-a', 'identifier_replacement', 'op-prefixed', 'account:user-a', 'user-a', 'admin-1',
         '"x@example.com"', '"y@example.com"', '${'3'.repeat(64)}', '${'4'.repeat(64)}',
         1, '{}', '{}', NULL, 1),
        ('hist-other', 'tenant-a', 'identifier_replacement', 'op-other', 'user-b', 'user-b', 'user-b',
         '"b0@example.com"', '"b@example.com"', '${'5'.repeat(64)}', '${'6'.repeat(64)}',
         1, '{}', '{}', NULL, 1);
      INSERT INTO pii_identity_operations
        (operation_id, tenant_id, operation_kind, account_id, user_id, state,
         raw_payload_json, raw_values_erased_at, attempt_count, attempt_limit, consumed_at, created_at, updated_at)
      VALUES
        ('ch-open', 'tenant-a', 'identifier_challenge', 'user-a', 'user-a', 'pending', '"next@example.com"', NULL, 1, 5, NULL, 1, 1),
        ('ch-used', 'tenant-a', 'identifier_challenge', 'user-a', 'user-a', 'consumed', '"a@example.com"', NULL, 1, 5, 10, 1, 1),
        ('ch-other', 'tenant-a', 'identifier_challenge', 'user-b', 'user-b', 'pending', '"b@example.com"', NULL, 0, 5, NULL, 1, 1);
      INSERT INTO pii_identity_operations
        (operation_id, tenant_id, operation_kind, account_id, user_id, state,
         raw_payload_json, raw_values_erased_at, created_at, updated_at)
      VALUES
        ('un-blocked', 'tenant-a', 'external_unlink', 'account:user-a', 'user-a', 'blocked',
         '{"issuer":"github","subject":"a@users.example"}', NULL, 1, 1),
        ('un-other', 'tenant-a', 'external_unlink', 'account:user-b', 'user-b', 'blocked',
         '{"issuer":"github","subject":"b@users.example"}', NULL, 1, 1);
      INSERT INTO pii_identity_operations
        (operation_id, tenant_id, operation_kind, account_id, user_id, state,
         raw_payload_json, projections_json, challenge_verifier, created_at, updated_at)
      VALUES
        ('gu-done', 'tenant-a', 'guest_upgrade', 'account:user-a', 'user-a', 'completed',
         '{"email":"a@example.com"}', '{}', 'v', 1, 1),
        ('gu-other', 'tenant-a', 'guest_upgrade', 'account:user-b', 'user-b', 'completed',
         '{"email":"b@example.com"}', '{}', 'v', 1, 1);
      INSERT INTO screen_responses
        (id, tenant_id, account_id, user_id, screen_id, screen_key, answers_json, created_at, updated_at)
      VALUES
        ('r-a', 'tenant-a', 'account:user-a', 'user-a', 's', 'k', '{}', 1, 1),
        ('r-b', 'tenant-a', 'account:user-b', 'user-b', 's', 'k', '{}', 1, 1);
    `);
    core = openDatabase();
    core.exec(`
      CREATE TABLE identity_accounts (
        id TEXT PRIMARY KEY,
        tenant_id TEXT,
        user_id TEXT,
        custom_fields_json TEXT DEFAULT '{}',
        version INTEGER DEFAULT 1
      );
      INSERT INTO identity_accounts VALUES
        ('account:user-a', 'tenant-a', 'user-a', '{"department":{"value":"Sales","type":"string"}}', 1),
        ('account:user-b', 'tenant-a', 'user-b', '{"department":{"value":"Legal","type":"string"}}', 1);
    `);
  });

  afterEach(() => {
    pii?.close();
    core?.close();
  });

  it('erases what the account kept, for this account only', async () => {
    await eraseRetainedAccountPii(new SqliteAdapter(pii), new SqliteAdapter(core), ACCOUNT, NOW);

    expect(
      pii
        .prepare(
          'SELECT tenant_id, user_id, email, display_name, claims_json, custom_attributes_json, lifecycle_state FROM account_pii_records ORDER BY tenant_id, user_id'
        )
        .all()
    ).toEqual([
      {
        tenant_id: 'tenant-a',
        user_id: 'user-a',
        email: null,
        display_name: null,
        claims_json: '{}',
        custom_attributes_json: '{}',
        lifecycle_state: 'active',
      },
      {
        tenant_id: 'tenant-a',
        user_id: 'user-b',
        email: 'b@example.com',
        display_name: null,
        claims_json: '{}',
        custom_attributes_json: '{}',
        lifecycle_state: 'active',
      },
      {
        tenant_id: 'tenant-b',
        user_id: 'user-a',
        email: 't@example.com',
        display_name: null,
        claims_json: '{}',
        custom_attributes_json: '{}',
        lifecycle_state: 'active',
      },
    ]);
    expect(
      pii
        .prepare(
          `SELECT id, tenant_id, user_id, provider_id, provider_user_id, provider_email,
                  provider_name, raw_attributes, raw_claims, profile_data,
                  access_token_encrypted, refresh_token_encrypted, token_expires_at,
                  updated_at, provisioning_state
             FROM linked_identities WHERE id = 'li-a'`
        )
        .get()
    ).toEqual({
      id: 'li-a',
      tenant_id: 'tenant-a',
      user_id: 'user-a',
      // The sign-in identifiers stay.
      provider_id: 'google',
      provider_user_id: 'sub-a',
      provider_email: null,
      provider_name: null,
      raw_attributes: null,
      raw_claims: null,
      profile_data: null,
      // The stored provider token goes too (a sign-in through the provider gets a new one).
      access_token_encrypted: null,
      refresh_token_encrypted: null,
      token_expires_at: null,
      updated_at: NOW,
      provisioning_state: 'active',
    });
    expect(
      pii.prepare("SELECT provider_email FROM linked_identities WHERE id = 'li-b'").get()
    ).toEqual({ provider_email: 'b@gmail.com' });
    expect(
      pii
        .prepare(
          `SELECT operation_id, old_value_json, new_value_json, raw_values_erased_at
             FROM pii_audit_events
            WHERE event_kind = 'identifier_replacement'
            ORDER BY operation_id`
        )
        .all()
    ).toEqual([
      {
        operation_id: 'op-done',
        old_value_json: null,
        new_value_json: null,
        raw_values_erased_at: NOW_SECONDS,
      },
      {
        operation_id: 'op-other',
        old_value_json: '"b0@example.com"',
        new_value_json: '"b@example.com"',
        raw_values_erased_at: null,
      },
      {
        operation_id: 'op-prefixed',
        old_value_json: null,
        new_value_json: null,
        raw_values_erased_at: NOW_SECONDS,
      },
    ]);
    expect(
      pii
        .prepare(
          `SELECT operation_id, raw_payload_json, raw_values_erased_at
             FROM pii_identity_operations
            WHERE operation_kind = 'external_unlink'
            ORDER BY operation_id`
        )
        .all()
    ).toEqual([
      // A stopped unlinking's identifier (no longer a sign-in identifier) is erased.
      { operation_id: 'un-blocked', raw_payload_json: null, raw_values_erased_at: NOW_SECONDS },
      {
        operation_id: 'un-other',
        raw_payload_json: '{"issuer":"github","subject":"b@users.example"}',
        raw_values_erased_at: null,
      },
    ]);
    expect(
      pii
        .prepare(
          `SELECT operation_id, raw_payload_json AS proof_payload_json, challenge_verifier
             FROM pii_identity_operations
            WHERE operation_kind = 'guest_upgrade'
            ORDER BY operation_id`
        )
        .all()
    ).toEqual([
      { operation_id: 'gu-done', proof_payload_json: null, challenge_verifier: null },
      {
        operation_id: 'gu-other',
        proof_payload_json: '{"email":"b@example.com"}',
        challenge_verifier: 'v',
      },
    ]);
    expect(
      pii
        .prepare(
          `SELECT operation_id AS challenge_id, raw_payload_json AS normalized_value_json,
                  raw_values_erased_at AS raw_value_erased_at, attempt_count
             FROM pii_identity_operations
            WHERE operation_kind = 'identifier_challenge'
            ORDER BY operation_id`
        )
        .all()
    ).toEqual([
      // An unused challenge is used up: its code is answered as invalid.
      {
        challenge_id: 'ch-open',
        normalized_value_json: 'null',
        raw_value_erased_at: NOW_SECONDS,
        attempt_count: 5,
      },
      {
        challenge_id: 'ch-other',
        normalized_value_json: '"b@example.com"',
        raw_value_erased_at: null,
        attempt_count: 0,
      },
      {
        challenge_id: 'ch-used',
        normalized_value_json: 'null',
        raw_value_erased_at: NOW_SECONDS,
        attempt_count: 1,
      },
    ]);
    expect(pii.prepare('SELECT id FROM screen_responses').all()).toEqual([{ id: 'r-b' }]);
    expect(
      core
        .prepare("SELECT user_id FROM identity_accounts WHERE custom_fields_json != '{}'")
        .all()
    ).toEqual([{ user_id: 'user-b' }]);
  });

  it("keeps a pending identity provider account creation's plan (the deletion waits for it)", async () => {
    pii.exec(`UPDATE linked_identities SET provisioning_state = 'pending' WHERE id = 'li-a'`);

    expect(await findPiiOnlyErasureBlocker(new SqliteAdapter(pii), ACCOUNT)).toBe(
      'account_provisioning_pending'
    );
    await eraseRetainedAccountPii(new SqliteAdapter(pii), new SqliteAdapter(core), ACCOUNT, NOW);
    expect(
      pii.prepare("SELECT profile_data FROM linked_identities WHERE id = 'li-a'").get()
    ).toEqual({ profile_data: '{"name":"Ann"}' });
  });

  it('waits while an identifier change is in progress', async () => {
    const adapter = new SqliteAdapter(pii);
    expect(await findPiiOnlyErasureBlocker(adapter, ACCOUNT)).toBeNull();
    pii.exec(`INSERT INTO pii_identity_operations
      (operation_id, tenant_id, operation_kind, account_id, user_id, state, created_at, updated_at)
      VALUES ('op-open', 'tenant-a', 'identifier_replacement', 'user-a', 'user-a', 'directory_pending', 1, 1)`);
    expect(await findPiiOnlyErasureBlocker(adapter, ACCOUNT)).toBe('identifier_change_in_progress');
    // Another account's change does not hold this one.
    expect(
      await findPiiOnlyErasureBlocker(adapter, { tenantId: 'tenant-a', userId: 'user-b' })
    ).toBeNull();
  });

  it('waits while an unlinking or a guest registration is under way', async () => {
    const adapter = new SqliteAdapter(pii);
    pii.exec(`INSERT INTO pii_identity_operations
      (operation_id, tenant_id, operation_kind, account_id, user_id, state, raw_payload_json, challenge_verifier, created_at, updated_at)
      VALUES ('gu-open', 'tenant-a', 'guest_upgrade', 'account:user-a', 'user-a', 'verified', '{"email":"a@example.com"}', 'v', 1, 1)`);
    expect(await findPiiOnlyErasureBlocker(adapter, ACCOUNT)).toBe('guest_upgrade_in_progress');
    pii.exec(`INSERT INTO pii_identity_operations
      (operation_id, tenant_id, operation_kind, account_id, user_id, state, raw_payload_json, created_at, updated_at)
      VALUES ('un-open', 'tenant-a', 'external_unlink', 'account:user-a', 'user-a', 'pending', '{"issuer":"github","subject":"a@users.example"}', 1, 1)`);
    expect(await findPiiOnlyErasureBlocker(adapter, ACCOUNT)).toBe('external_unlink_in_progress');
  });

  it("redacts earlier webhook events' addresses, keeping a removal notice to its expiry", async () => {
    await redactEarlierWebhookEmailSnapshots(new SqliteAdapter(pii), ACCOUNT);

    const rows = pii
      .prepare(
        'SELECT user_id, webhook_snapshot_json FROM account_pii_records WHERE webhook_snapshot_json IS NOT NULL ORDER BY user_id'
      )
      .all() as Array<{ user_id: string; webhook_snapshot_json: string }>;
    const flattened = rows.flatMap((row) =>
      Object.entries(
        JSON.parse(row.webhook_snapshot_json) as Record<
          string,
          { email_before_json: string; email_after_json: string }
        >
      ).map(([id, entry]) => ({
        id,
        email_before_json: entry.email_before_json,
        email_after_json: entry.email_after_json,
      }))
    );
    flattened.sort((left, right) => left.id.localeCompare(right.id));
    expect(flattened).toEqual([
      // Redacted as JSON null: a delivery still sends the event, without the address.
      { id: 'evt-a', email_before_json: 'null', email_after_json: 'null' },
      { id: 'evt-b', email_before_json: '"b0@example.com"', email_after_json: '"b@example.com"' },
      // The notice that the address was removed (the deletion's own, also when it is retried).
      { id: 'evt-removed', email_before_json: '"a@example.com"', email_after_json: 'null' },
    ]);
  });

  it('can run again (a retried deletion)', async () => {
    await eraseRetainedAccountPii(new SqliteAdapter(pii), new SqliteAdapter(core), ACCOUNT, NOW);
    await expect(
      eraseRetainedAccountPii(new SqliteAdapter(pii), new SqliteAdapter(core), ACCOUNT, NOW + 1000)
    ).resolves.toBeUndefined();
    expect(
      pii
        .prepare(
          "SELECT raw_values_erased_at AS raw_value_erased_at FROM pii_identity_operations WHERE operation_kind = 'identifier_challenge' AND operation_id = 'ch-open'"
        )
        .get()
    ).toEqual({ raw_value_erased_at: NOW_SECONDS });
  });
});
