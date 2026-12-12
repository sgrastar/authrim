import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';

import { resolve } from 'node:path';
import { DatabaseSync, type SQLiteDatabase } from './test-sqlite';
type StatementSync = ReturnType<SQLiteDatabase['prepare']>;
import { fileURLToPath } from 'node:url';
import { createD1Adapter, type DatabaseAdapter, type LookupBlindIndex } from '@authrim/ar-lib-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  IdentifierReplacementCoordinator,
  isPermanentIdentifierReplacementFailure,
} from '../identifier-replacement-coordinator';
import { IdentifierReplacementOperationRepository } from '../identifier-replacement-operation';
import { openCoreStore } from './helpers/core-schema-sqlite';

type SqlValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const NOW = 1_100;
const OLD_HASH = 'a'.repeat(64);
const NEW_HASH = 'b'.repeat(64);
const OLD_CURRENT = '1'.repeat(64);
const OLD_PREVIOUS = '2'.repeat(64);
const NEW_CURRENT = '3'.repeat(64);
const NEW_PREVIOUS = '4'.repeat(64);

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly values: SqlValue[]
  ) {}

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.values) as T | undefined) ?? null;
  }

  async all<T>() {
    return { success: true, results: this.statement.all(...this.values) as T[], meta: {} };
  }

  async run<T>() {
    const result = this.statement.run(...this.values);
    return { success: true, results: [] as T[], meta: { changes: Number(result.changes) } };
  }
}

class PreparedStatement {
  constructor(private readonly statement: StatementSync) {}

  bind(...values: unknown[]): BoundStatement {
    return new BoundStatement(
      this.statement,
      values.map((value) => {
        if (
          typeof value === 'string' ||
          typeof value === 'number' ||
          value === null ||
          value instanceof Uint8Array
        ) {
          return value;
        }
        throw new Error('unsupported_test_sqlite_value');
      })
    );
  }
}

function d1(database: SQLiteDatabase): D1Database {
  const session = {
    prepare: (sql: string) => new PreparedStatement(database.prepare(sql)),
    async batch<T>(statements: BoundStatement[]) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const result = [];
        for (const statement of statements) result.push(await statement.run<T>());
        database.exec('COMMIT');
        return result;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    getBookmark: () => 'bookmark',
  };
  return { ...session, withSession: () => session } as unknown as D1Database;
}

function index(
  generation: number,
  digest: string,
  bucket: number,
  indexKind: LookupBlindIndex['indexKind'] = 'email_exact'
): LookupBlindIndex {
  return {
    indexKind,
    normalizationVersion: 1,
    hmacKeyGeneration: generation,
    digest,
    virtualBucket: bucket,
  };
}

describe('IdentifierReplacementCoordinator', () => {
  let pii: SQLiteDatabase;
  let oldLookup: SQLiteDatabase;
  let newLookup: SQLiteDatabase;
  let repository: IdentifierReplacementOperationRepository;
  const revokeCredentials = vi.fn(async () => {});

  beforeEach(async () => {
    revokeCredentials.mockClear();
    pii = new DatabaseSync(':memory:');
    oldLookup = new DatabaseSync(':memory:');
    newLookup = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/pii/d1'))) {
      pii.exec(sql);
    }
    pii.exec('PRAGMA foreign_keys = ON;');
    for (const database of [oldLookup, newLookup]) {
      for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1'))) {
        database.exec(sql);
      }
      database.exec('PRAGMA foreign_keys = ON;');
    }
    pii
      .prepare(
        `INSERT INTO account_pii_records (
           tenant_id, account_id, user_id, subject_id, lifecycle_state,
           email, claims_json, custom_attributes_json, version, created_at, updated_at
         ) VALUES ('tenant-a', 'account:account-a', 'account-a', 'subject:account-a',
                   'active', ?, '{}', '{}', 1, 900, 900)`
      )
      .run('old@example.test');
    pii
      .prepare(
        `INSERT INTO pii_identity_operations (
           operation_id, tenant_id, operation_kind, account_id, user_id, state,
           identifier_kind, raw_payload_json, value_sha256, challenge_verifier,
           attempt_limit, expires_at, consumed_at,
           initiating_session_ref, recent_reauth_verified_at, created_at, updated_at
         ) VALUES ('challenge-1', 'tenant-a', 'identifier_challenge', 'account-a', 'account-a',
                   'consumed', 'email_exact', ?, ?, ?, 5,
                   1500, 1050, 'session-a', 900, 1000, 1050)`
      )
      .run(JSON.stringify('new@example.test'), NEW_HASH, 'e'.repeat(64));
    const oldIndexes = [index(8, OLD_CURRENT, 10), index(7, OLD_PREVIOUS, 11)];
    for (const oldIndex of oldIndexes) {
      oldLookup
        .prepare(
          `INSERT INTO lookup_identifiers (
             virtual_bucket, index_kind, normalization_version, hmac_key_generation,
             identifier_blind_digest, tenant_id, account_id, route_schema_version,
             account_route_generation, required_binding_route_generation, residency_policy_id,
             route_projection_json, tenant_lifecycle_state, runtime_route_status,
             lifecycle_state, created_at, updated_at
           ) VALUES (?, 'email_exact', 1, ?, ?, 'tenant-a', 'account:account-a', 1, 1, 1,
                     'global', '{}', 'active', 'active', 'active', 900, 900)`
        )
        .run(oldIndex.virtualBucket, oldIndex.hmacKeyGeneration, oldIndex.digest);
      oldLookup
        .prepare(
          `UPDATE lookup_bucket_counters
              SET estimated_active_identifier_count = estimated_active_identifier_count + 1
            WHERE virtual_bucket = ?`
        )
        .run(oldIndex.virtualBucket);
      oldLookup
        .prepare(
          `INSERT INTO lookup_identifier_claims (
             claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
             hmac_key_generation, identifier_blind_digest, claim_id, account_id,
             claim_state, operation_id, created_at, committed_at, updated_at
           ) VALUES ('reservation', ?, 'tenant-a', 'email_exact', 1, ?, ?, '', 'account:account-a',
                     'committed', 'account-create-1', 900, 900, 900)`
        )
        .run(oldIndex.virtualBucket, oldIndex.hmacKeyGeneration, oldIndex.digest);
    }
    repository = new IdentifierReplacementOperationRepository(
      createD1Adapter(d1(pii), 'pii'),
      () => NOW
    );
    await repository.create({
      operationId: 'replacement-1',
      outboxId: 'outbox-1',
      tenantId: 'tenant-a',
      accountId: 'account-a',
      authority: 'self_service',
      actorRef: 'account-a',
      idempotencyKeySha256: 'c'.repeat(64),
      requestFingerprintSha256: 'd'.repeat(64),
      challengeId: 'challenge-1',
      initiatingSessionRef: 'session-a',
      oldValue: 'old@example.test',
      newValue: 'new@example.test',
      oldValueSha256: OLD_HASH,
      newValueSha256: NEW_HASH,
      oldIndexes,
      newIndexes: [index(8, NEW_CURRENT, 12), index(7, NEW_PREVIOUS, 13)],
      authorityEvidence: { authority: 'account_session' },
      verificationEvidence: { method: 'email_otp', verifiedAt: 1050 },
    });
  });

  afterEach(() => {
    pii.close();
    oldLookup.close();
    newLookup.close();
  });

  function coordinator(
    revoke = revokeCredentials,
    enqueueOldIdentifierNotification?: (input: {
      operationId: string;
      tenantId: string;
      accountId: string;
      oldValue: string;
    }) => Promise<void>
  ) {
    return new IdentifierReplacementCoordinator({
      pii: createD1Adapter(d1(pii), 'pii'),
      webhookCoreForAccount: async () =>
        ({
          queryOne: async () => ({ id: 'canonical-account-a', registration_state: 'registered' }),
        }) as unknown as DatabaseAdapter,
      lookupForBucket: async (bucket) => d1(bucket < 12 ? oldLookup : newLookup),
      revokeCredentials: revoke,
      enqueueOldIdentifierNotification,
      now: () => NOW,
    });
  }

  it('classifies integrity and reservation failures separately from runtime outages', () => {
    expect(
      isPermanentIdentifierReplacementFailure(
        new Error('identifier_replacement_reservation_conflict')
      )
    ).toBe(true);
    expect(isPermanentIdentifierReplacementFailure(new Error('binding_unavailable'))).toBe(false);
  });

  it('switches PII in place and converges both HMAC generations before completion', async () => {
    const timestamp = Date.UTC(2026, 8, 11, 12, 0, 0, 789);
    const clock = vi.spyOn(Date, 'now').mockReturnValue(timestamp);
    await expect(
      coordinator().resume({
        operationId: 'replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).resolves.toEqual({ state: 'completed' });
    clock.mockRestore();
    const outboxRow = pii
      .prepare("SELECT payload_json FROM pii_event_outbox WHERE topic = 'account.webhook'")
      .get() as { payload_json: string };
    expect(JSON.parse(outboxRow.payload_json)).toMatchObject({
      occurred_at: timestamp,
      event_type: 'account.email.changed',
    });
    const piiRow = pii
      .prepare("SELECT webhook_snapshot_json FROM account_pii_records WHERE user_id = 'account-a'")
      .get() as { webhook_snapshot_json: string };
    const snapshots = Object.values(
      JSON.parse(piiRow.webhook_snapshot_json) as Record<
        string,
        { email_before_json: string; email_after_json: string }
      >
    );
    expect(snapshots[0]).toMatchObject({
      email_before_json: JSON.stringify('old@example.test'),
      email_after_json: JSON.stringify('new@example.test'),
    });
    await coordinator().resume({
      operationId: 'replacement-1',
      tenantId: 'tenant-a',
      accountId: 'account-a',
    });
    expect(
      pii.prepare("SELECT id FROM pii_event_outbox WHERE topic = 'account.webhook'").all()
    ).toHaveLength(1);
    expect(
      pii.prepare(`SELECT email FROM account_pii_records WHERE user_id = 'account-a'`).get()
    ).toEqual({ email: 'new@example.test' });
    expect(
      oldLookup
        .prepare(`SELECT DISTINCT lifecycle_state FROM lookup_identifiers ORDER BY lifecycle_state`)
        .all()
    ).toEqual([{ lifecycle_state: 'disabled' }]);
    expect(
      newLookup
        .prepare(`SELECT DISTINCT lifecycle_state FROM lookup_identifiers ORDER BY lifecycle_state`)
        .all()
    ).toEqual([{ lifecycle_state: 'active' }]);
    expect(
      newLookup
        .prepare(
          `SELECT DISTINCT claim_state FROM lookup_identifier_claims WHERE claim_kind = 'replacement'`
        )
        .all()
    ).toEqual([{ claim_state: 'completed' }]);
    expect(
      oldLookup
        .prepare(
          `SELECT DISTINCT claim_state FROM lookup_identifier_claims WHERE claim_kind = 'reservation'`
        )
        .all()
    ).toEqual([{ claim_state: 'released' }]);
    expect(revokeCredentials).toHaveBeenCalledWith({
      tenantId: 'tenant-a',
      accountId: 'account-a',
      initiatingSessionRef: 'session-a',
    });
    expect(
      newLookup
        .prepare(
          `SELECT SUM(successful_route_publication_count) AS count
             FROM lookup_bucket_counters`
        )
        .get()
    ).toEqual({ count: 2 });

    await coordinator().resume({
      operationId: 'replacement-1',
      tenantId: 'tenant-a',
      accountId: 'account-a',
    });
    expect(revokeCredentials).toHaveBeenCalledTimes(1);
    expect(
      newLookup
        .prepare(
          `SELECT SUM(successful_route_publication_count) AS count
             FROM lookup_bucket_counters`
        )
        .get()
    ).toEqual({ count: 2 });
  });

  it('does not disable the old route when the new bucket publication counter is missing', async () => {
    newLookup.prepare(`DELETE FROM lookup_bucket_counters WHERE virtual_bucket = 12`).run();

    await expect(
      coordinator().resume({
        operationId: 'replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).rejects.toThrow('identifier_replacement_publication_counter_missing');
    expect(
      oldLookup
        .prepare(`SELECT DISTINCT lifecycle_state FROM lookup_identifiers ORDER BY lifecycle_state`)
        .all()
    ).toEqual([{ lifecycle_state: 'active' }]);
  });

  it('replaces a SCIM userName external subject and skips the email notification', async () => {
    pii
      .prepare(
        `UPDATE account_pii_records
            SET preferred_username = ?
          WHERE tenant_id = 'tenant-a' AND user_id = 'account-a'`
      )
      .run('OldUser');
    const oldIndexes = [
      index(8, '5'.repeat(64), 8, 'external_subject'),
      index(7, '6'.repeat(64), 9, 'external_subject'),
    ];
    for (const oldIndex of oldIndexes) {
      oldLookup
        .prepare(
          `INSERT INTO lookup_identifiers (
             virtual_bucket, index_kind, normalization_version, hmac_key_generation,
             identifier_blind_digest, tenant_id, account_id, route_schema_version,
             account_route_generation, required_binding_route_generation, residency_policy_id,
             route_projection_json, tenant_lifecycle_state, runtime_route_status,
             lifecycle_state, created_at, updated_at
           ) VALUES (?, 'external_subject', 1, ?, ?, 'tenant-a', 'account:account-a', 1, 1, 1,
                     'global', '{}', 'active', 'active', 'active', 900, 900)`
        )
        .run(oldIndex.virtualBucket, oldIndex.hmacKeyGeneration, oldIndex.digest);
      oldLookup
        .prepare(
          `UPDATE lookup_bucket_counters
              SET estimated_active_identifier_count = estimated_active_identifier_count + 1
            WHERE virtual_bucket = ?`
        )
        .run(oldIndex.virtualBucket);
      oldLookup
        .prepare(
          `INSERT INTO lookup_identifier_claims (
             claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
             hmac_key_generation, identifier_blind_digest, claim_id, account_id,
             claim_state, operation_id, created_at, committed_at, updated_at
           ) VALUES ('reservation', ?, 'tenant-a', 'external_subject', 1, ?, ?, '', 'account:account-a',
                     'committed', 'account-create-username', 900, 900, 900)`
        )
        .run(oldIndex.virtualBucket, oldIndex.hmacKeyGeneration, oldIndex.digest);
    }
    await repository.create({
      operationId: 'username-replacement-1',
      outboxId: 'username-outbox-1',
      tenantId: 'tenant-a',
      accountId: 'account-a',
      authority: 'scim',
      identifierKind: 'external_subject',
      actorRef: 'scim-token:test',
      idempotencyKeySha256: 'e'.repeat(64),
      requestFingerprintSha256: 'f'.repeat(64),
      oldValue: 'OldUser',
      newValue: 'NewUser',
      oldValueSha256: '7'.repeat(64),
      newValueSha256: '8'.repeat(64),
      oldIndexes,
      newIndexes: [
        index(8, '9'.repeat(64), 22, 'external_subject'),
        index(7, 'a'.repeat(64), 23, 'external_subject'),
      ],
      authorityEvidence: { authority: 'scim_bearer' },
      verificationEvidence: { method: 'scim_mapping' },
    });
    const notification = vi.fn(async () => {});

    await expect(
      coordinator(revokeCredentials, notification).resume({
        operationId: 'username-replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).resolves.toEqual({ state: 'completed' });
    expect(
      pii
        .prepare(`SELECT preferred_username FROM account_pii_records WHERE user_id = 'account-a'`)
        .get()
    ).toEqual({ preferred_username: 'NewUser' });
    expect(
      newLookup
        .prepare(
          `SELECT DISTINCT index_kind, lifecycle_state
             FROM lookup_identifiers WHERE index_kind = 'external_subject'`
        )
        .all()
    ).toEqual([{ index_kind: 'external_subject', lifecycle_state: 'active' }]);
    expect(notification).not.toHaveBeenCalled();
  });

  it('keeps the new authority and resumes forward when credential revocation fails', async () => {
    const failedRevoke = vi.fn(async () => {
      throw new Error('revocation_unavailable');
    });
    await expect(
      coordinator(failedRevoke).resume({
        operationId: 'replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).rejects.toThrow('revocation_unavailable');
    expect(
      pii
        .prepare(
          `SELECT state FROM pii_identity_operations
            WHERE operation_id = 'replacement-1' AND operation_kind = 'identifier_replacement'`
        )
        .get()
    ).toEqual({ state: 'revocation_pending' });
    expect(
      oldLookup
        .prepare(
          `SELECT DISTINCT claim_state FROM lookup_identifier_claims WHERE claim_kind = 'reservation'`
        )
        .all()
    ).toEqual([{ claim_state: 'releasing' }]);
    expect(
      pii.prepare(`SELECT email FROM account_pii_records WHERE user_id = 'account-a'`).get()
    ).toEqual({ email: 'new@example.test' });
    await expect(
      coordinator().resume({
        operationId: 'replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).resolves.toEqual({ state: 'completed' });
  });

  it('keeps old reservations unreleased until the notification intent is durably enqueued', async () => {
    const failedNotification = vi.fn(async () => {
      throw new Error('notification_unavailable');
    });
    await expect(
      coordinator(revokeCredentials, failedNotification).resume({
        operationId: 'replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).rejects.toThrow('notification_unavailable');
    expect(
      oldLookup
        .prepare(
          `SELECT DISTINCT claim_state FROM lookup_identifier_claims WHERE claim_kind = 'reservation'`
        )
        .all()
    ).toEqual([{ claim_state: 'releasing' }]);
    expect(
      pii
        .prepare(
          `SELECT state FROM pii_identity_operations
            WHERE operation_id = 'replacement-1' AND operation_kind = 'identifier_replacement'`
        )
        .get()
    ).toEqual({ state: 'revocation_pending' });

    const deliveredNotification = vi.fn(async () => {});
    await expect(
      coordinator(revokeCredentials, deliveredNotification).resume({
        operationId: 'replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).resolves.toEqual({ state: 'completed' });
    expect(
      oldLookup
        .prepare(
          `SELECT DISTINCT claim_state FROM lookup_identifier_claims WHERE claim_kind = 'reservation'`
        )
        .all()
    ).toEqual([{ claim_state: 'released' }]);
    expect(deliveredNotification).toHaveBeenCalledTimes(1);
  });

  it('fails before the authoritative switch when another account owns the new reservation', async () => {
    newLookup.exec(
      `INSERT INTO lookup_identifier_claims (
         claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
         hmac_key_generation, identifier_blind_digest, claim_id, account_id,
         claim_state, operation_id, created_at, updated_at
       ) VALUES ('reservation', 12, 'tenant-a', 'email_exact', 1, 8, '${NEW_CURRENT}', '', 'account-b',
                 'committed', 'other-operation', 1000, 1000)`
    );
    await expect(
      coordinator().resume({
        operationId: 'replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).rejects.toThrow('identifier_replacement_reservation_conflict');
    expect(
      pii.prepare(`SELECT email FROM account_pii_records WHERE user_id = 'account-a'`).get()
    ).toEqual({ email: 'old@example.test' });
  });

  it('reclaims a released identifier reservation for the replacement account', async () => {
    newLookup.exec(
      `INSERT INTO lookup_identifier_claims (
         claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
         hmac_key_generation, identifier_blind_digest, claim_id, account_id,
         claim_state, operation_id, created_at, released_at, updated_at
       ) VALUES
         ('reservation', 12, 'tenant-a', 'email_exact', 1, 8, '${NEW_CURRENT}', '', 'account-b',
          'released', 'old-operation-8', 900, 950, 950),
         ('reservation', 13, 'tenant-a', 'email_exact', 1, 7, '${NEW_PREVIOUS}', '', 'account-b',
          'released', 'old-operation-7', 900, 950, 950)`
    );

    await expect(
      coordinator().resume({
        operationId: 'replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).resolves.toEqual({ state: 'completed' });
    expect(
      newLookup
        .prepare(
          `SELECT account_id, operation_id, claim_state
             FROM lookup_identifier_claims
            WHERE claim_kind = 'reservation'
            ORDER BY hmac_key_generation DESC`
        )
        .all()
    ).toEqual([
      {
        account_id: 'account:account-a',
        operation_id: 'replacement-1',
        claim_state: 'committed',
      },
      {
        account_id: 'account:account-a',
        operation_id: 'replacement-1',
        claim_state: 'committed',
      },
    ]);
  });

  it('rejects a mismatched reflected Lookup gate before changing PII', async () => {
    newLookup.exec(
      `INSERT INTO lookup_identifier_claims (
         claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
         hmac_key_generation, identifier_blind_digest, claim_id, account_id,
         claim_state, operation_id, old_virtual_bucket, old_blind_digest,
         created_at, updated_at
       ) VALUES ('replacement', 12, 'tenant-a', 'email_exact', 1, 8, '${NEW_CURRENT}',
                 'replacement-1', 'account-a', 'pending', 'replacement-1',
                 10, '${'9'.repeat(64)}', 1000, 1000)`
    );
    await expect(
      coordinator().resume({
        operationId: 'replacement-1',
        tenantId: 'tenant-a',
        accountId: 'account-a',
      })
    ).rejects.toThrow('identifier_replacement_gate_mismatch');
    expect(
      pii.prepare(`SELECT email FROM account_pii_records WHERE user_id = 'account-a'`).get()
    ).toEqual({ email: 'old@example.test' });
  });
  it('clears verification before an administrator switches PII, survives a retry and isolates tenants', async () => {
    const core = openCoreStore();
    try {
      core.db
        .exec(`INSERT INTO identity_subjects (id,tenant_id,subject_type,lifecycle_state,created_at,updated_at) VALUES ('subject-a','tenant-a','person','active',1,1);
        INSERT INTO identity_accounts (id, tenant_id, user_id, primary_subject_id,
        account_type, registration_state, lifecycle_state, directory_publication_state, created_at, updated_at)
        VALUES ('account:account-a', 'tenant-a', 'account-a', 'subject-a', 'user', 'registered', 'active', 'active', 1, 1);
        INSERT INTO contact_points (id, tenant_id, subject_id, account_id, contact_type, purpose,
          normalized_hash, value_storage_ref, is_primary, verification_state, lifecycle_state, created_at, updated_at)
        VALUES ('contact-a','tenant-a','subject-a','account:account-a','email','primary',NULL,'ref',1,'verified','active',1,1),
          ('contact-other','tenant-other','subject-a','account:account-a','email','primary',NULL,'ref',1,'verified','active',1,1),
          ('contact-secondary','tenant-a','subject-a','account:account-a','email','secondary',NULL,'ref',0,'verified','active',1,1);`);
      pii.exec(
        `UPDATE pii_identity_operations
            SET authority = 'admin', initiating_session_ref = NULL
          WHERE operation_id = 'replacement-1' AND operation_kind = 'identifier_replacement'`
      );
      const adapter = createD1Adapter(d1(pii), 'pii');
      const batch = adapter.batch.bind(adapter);
      let fail = true;
      vi.spyOn(adapter, 'batch').mockImplementation(async (statements) => {
        if (fail && statements.some((s) => s.sql.includes('UPDATE account_pii_records'))) {
          fail = false;
          expect(
            core.db
              .prepare(`SELECT verification_state FROM contact_points WHERE id = 'contact-a'`)
              .get()
          ).toEqual({ verification_state: 'unverified' });
          throw new Error('temporary_pii_failure');
        }
        return batch(statements);
      });
      const instance = new IdentifierReplacementCoordinator({
        pii: adapter,
        webhookCoreForAccount: async () => core.adapter,
        lookupForBucket: async (bucket) => d1(bucket < 12 ? oldLookup : newLookup),
        revokeCredentials,
        now: () => NOW,
      });
      const input = { operationId: 'replacement-1', tenantId: 'tenant-a', accountId: 'account-a' };
      await expect(instance.resume(input)).rejects.toThrow('temporary_pii_failure');
      expect(
        pii.prepare(`SELECT email FROM account_pii_records WHERE user_id = 'account-a'`).get()
      ).toEqual({ email: 'old@example.test' });
      await expect(instance.resume(input)).resolves.toEqual({ state: 'completed' });
      expect(
        core.db
          .prepare(`SELECT verification_state FROM contact_points WHERE id = 'contact-other'`)
          .get()
      ).toEqual({ verification_state: 'verified' });
      expect(
        core.db
          .prepare(`SELECT verification_state FROM contact_points WHERE id = 'contact-secondary'`)
          .get()
      ).toEqual({ verification_state: 'verified' });
      expect(revokeCredentials).toHaveBeenCalledWith({
        tenantId: 'tenant-a',
        accountId: 'account-a',
        initiatingSessionRef: null,
      });
    } finally {
      core.db.close();
    }
  });
});
