/**
 * An account removal on a Lookup bucket under migration writes both mirrors (the source and the
 * target route). When one mirror's write fails and the removal is retried later, both mirrors
 * must end with the same retirement: the removal compares the mirrors' `retired_at` (its read
 * through the mirrored route throws on any difference) and the bucket copy's verification digest
 * includes it. The retirement time is the deletion's stored time, so the retry writes the value
 * the first attempt wrote, and rows a partial write already left apart converge on the earlier.
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync, type StatementSync } from './test-sqlite';
import {
  accountDirectoryRemovalOutboxId,
  buildLookupShardRegistryGenerationKey,
  buildLookupShardRegistrySnapshotKey,
  createLookupBlindIndex,
  signLookupShardRegistry,
  type AccountDirectoryRemovalPublication,
  type ControlLookupBucketMigrationView,
  type ControlLookupBucketWriteRoute,
  type Env,
} from '@authrim/ar-lib-core';
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { AccountDirectoryRemovalCoordinator } from '../account-directory-removal';
import { createLookupBucketWriteResolver } from '../lookup-bucket-write-route';
import { LookupBucketMigrationWorker } from '../lookup-bucket-migration-worker';
import { noRetryDatabaseAdapter } from '../account-store-resolver';

type SqlValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const KEY = { generation: 1, secret: '0123456789abcdef0123456789abcdef' };
/** The removal row's created_at: the deletion's stored time. */
const PREPARED_AT = 50;

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly values: SqlValue[]
  ) {}

  async first<T>(column?: string): Promise<T | null> {
    const row = this.statement.get(...this.values) as Record<string, unknown> | undefined;
    if (!row) return null;
    return (column === undefined ? row : row[column]) as T;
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

/** A D1 binding over SQLite; `failBatches` makes the next batches fail (a lost mirror write). */
function d1(database: DatabaseSync, control: { failBatches: number } = { failBatches: 0 }) {
  const session = {
    prepare: (sql: string) => new PreparedStatement(database.prepare(sql)),
    async batch<T>(statements: BoundStatement[]) {
      if (control.failBatches > 0) {
        control.failBatches -= 1;
        throw new Error('lookup_mirror_unavailable');
      }
      database.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run<T>());
        database.exec('COMMIT');
        return results;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    getBookmark: () => 'bookmark',
  };
  return { ...session, withSession: () => session } as unknown as D1Database;
}

describe('account removal on a bucket under migration (mirrored Lookup writes)', () => {
  let tenantDatabase: DatabaseSync;
  let source: DatabaseSync;
  let target: DatabaseSync;
  let targetControl: { failBatches: number };
  let privateJwk: JWK;
  let publicJwk: JWK;
  let registryToken: string;
  let publication: AccountDirectoryRemovalPublication;

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    privateJwk = { ...(await exportJWK(pair.privateKey)), kid: 'lookup-route-a', alg: 'EdDSA' };
    publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'lookup-route-a', alg: 'EdDSA' };
  });

  beforeEach(async () => {
    tenantDatabase = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/core/d1'))) {
      tenantDatabase.exec(sql);
    }
    source = new DatabaseSync(':memory:');
    target = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1'))) {
      source.exec(sql);
      target.exec(sql);
    }
    targetControl = { failBatches: 0 };
    const now = Math.floor(Date.now() / 1000);
    registryToken = await signLookupShardRegistry({
      registry: {
        environmentId: 'test',
        generation: 8,
        issuedAt: now - 1,
        expiresAt: now + 3600,
        ranges: [
          {
            startBucket: 0,
            endBucket: 4095,
            assignmentGeneration: 3,
            lookupShardId: 'lookup-a',
            bindingRef: 'LOOKUP_A',
          },
        ],
      },
      privateJwk,
    });

    const accountIndex = await createLookupBlindIndex('account_id', 'account-a', KEY);
    const emailIndex = await createLookupBlindIndex('email_exact', 'person@example.com', KEY);
    publication = {
      operationId: 'account-delete:x:accept',
      tenantId: 'tenant-a',
      accountId: 'account-a',
      idempotencyKey: 'account-delete:x:accept',
      routeProjection: {
        schemaVersion: 1,
        accountRouteGeneration: 1,
        residencyPolicyId: 'default-policy',
        targets: [
          {
            dataRole: 'tenant_core/users',
            residencyPartition: 'default',
            shardId: 'users-1',
            bindingRef: 'TDB_USERS_1',
            requiredBindingRouteGeneration: 1,
          },
          {
            dataRole: 'tenant_pii',
            residencyPartition: 'default',
            shardId: 'pii-1',
            bindingRef: 'TDB_PII_1',
            requiredBindingRouteGeneration: 1,
          },
        ],
      },
      scope: 'account',
      indexes: [accountIndex, emailIndex],
    };
    tenantDatabase
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state,
           directory_publication_state, created_at, updated_at)
         VALUES ('account-a', 'tenant-a', 'person', 'deleting', 'disabled', 1, 1)`
      )
      .run();
    tenantDatabase
      .prepare(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES (?, 'tenant-a', 'account_routing', 'account.routing', 'account_deleted',
                   'account', 'account-a', 1, 1, 1, ?, 'pending', 1, ?, ?)`
      )
      .run(
        accountDirectoryRemovalOutboxId(publication.operationId),
        JSON.stringify(publication),
        PREPARED_AT,
        PREPARED_AT
      );
    // The account's routes and reservation, already copied to the target (identical mirrors).
    for (const database of [source, target]) {
      for (const index of publication.indexes) {
        database
          .prepare(
            `INSERT INTO lookup_identifiers (
               virtual_bucket, index_kind, normalization_version, hmac_key_generation,
               identifier_blind_digest, tenant_id, account_id, route_schema_version,
               account_route_generation, required_binding_route_generation, residency_policy_id,
               route_projection_json, tenant_lifecycle_state, runtime_route_status,
               lifecycle_state, created_at, updated_at
             ) VALUES (?, ?, ?, ?, ?, 'tenant-a', 'account-a', 1, 1, 1, 'default-policy',
                       ?, 'active', 'active', 'active', 1, 1)`
          )
          .run(
            index.virtualBucket,
            index.indexKind,
            index.normalizationVersion,
            index.hmacKeyGeneration,
            index.digest,
            JSON.stringify(publication.routeProjection)
          );
        if (index.indexKind === 'account_id') continue;
        database
          .prepare(
            `INSERT INTO lookup_identifier_claims (
               claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
               hmac_key_generation, identifier_blind_digest, claim_id, account_id,
               claim_state, operation_id, committed_at, created_at, updated_at
             ) VALUES ('reservation', ?, 'tenant-a', ?, ?, ?, ?, '', 'account-a', 'committed',
                       'create-a', 1, 1, 1)`
          )
          .run(
            index.virtualBucket,
            index.indexKind,
            index.normalizationVersion,
            index.hmacKeyGeneration,
            index.digest
          );
      }
    }
  });

  afterEach(() => {
    tenantDatabase.close();
    source.close();
    target.close();
  });

  function env(): Env {
    const route = (virtualBucket: number): ControlLookupBucketWriteRoute => ({
      virtualBucket,
      primary: { lookupShardId: 'lookup-a', bindingRef: 'LOOKUP_A', assignmentGeneration: 3 },
      mirrors: [{ lookupShardId: 'lookup-b', bindingRef: 'LOOKUP_B', assignmentGeneration: 4 }],
      migration: { operationId: 'lookup-bucket:operation', state: 'backfilling' },
    });
    return {
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
      TENANT_RUNTIME_REGISTRY: {
        get: vi.fn(async (key: string) => {
          if (key === buildLookupShardRegistrySnapshotKey('test')) return registryToken;
          if (key === buildLookupShardRegistryGenerationKey('test')) return '8';
          return null;
        }),
      } as unknown as KVNamespace,
      CONTROL: {
        getLookupBucketWriteRoute: vi.fn(async (input: { virtualBucket: number }) =>
          route(input.virtualBucket)
        ),
      } as unknown as Env['CONTROL'],
      LOOKUP_A: d1(source),
      LOOKUP_B: d1(target, targetControl),
    } as unknown as Env;
  }

  async function coordinator(now: number) {
    return new AccountDirectoryRemovalCoordinator({
      tenantCore: d1(tenantDatabase),
      lookupForBucket: await createLookupBucketWriteResolver(env()),
      now: () => now,
    });
  }

  const routeRows = (database: DatabaseSync) =>
    database
      .prepare(
        `SELECT virtual_bucket, index_kind, lifecycle_state, runtime_route_status, created_at,
                updated_at, disabled_at, retired_at
           FROM lookup_identifiers ORDER BY index_kind`
      )
      .all();
  const outboxStatus = () =>
    (
      tenantDatabase
        .prepare(`SELECT status FROM core_event_outbox WHERE outbox_kind = 'account_routing'`)
        .get() as { status: string }
    ).status;

  async function verify(virtualBucket: number) {
    const view: ControlLookupBucketMigrationView = {
      operationId: 'lookup-bucket:operation',
      virtualBucket,
      source: { lookupShardId: 'lookup-a', bindingRef: 'LOOKUP_A', assignmentGeneration: 3 },
      target: { lookupShardId: 'lookup-b', bindingRef: 'LOOKUP_B', assignmentGeneration: 4 },
      state: 'verifying',
      fencingToken: 1,
      leaseExpiresAt: 10_000,
      backfillCursor: '{}',
      sourceRowCount: null,
      targetRowCount: null,
      verificationDigest: null,
      verificationAttemptCount: 0,
      graceExpiresAt: null,
    };
    const worker = new LookupBucketMigrationWorker(d1(source), d1(target), () => 300);
    let cursor: string | undefined;
    for (let iteration = 0; iteration < 40; iteration += 1) {
      const result = await worker.verifyNext(view, cursor);
      cursor = result.cursor;
      if (result.done) return result;
    }
    throw new Error('verification_did_not_complete');
  }

  it('a retry after a lost target write leaves both mirrors equal, completes and verifies', async () => {
    targetControl.failBatches = 1;
    await expect((await coordinator(100)).remove(publication)).rejects.toThrow(
      'lookup_mirror_unavailable'
    );
    // The source took the first index's retirement; the target did not.
    expect(routeRows(source)).not.toEqual(routeRows(target));
    expect(outboxStatus()).toBe('pending');

    await expect((await coordinator(200)).remove(publication)).resolves.toMatchObject({
      status: 201,
    });
    expect(routeRows(target)).toEqual(routeRows(source));
    for (const row of routeRows(source) as Array<Record<string, unknown>>) {
      expect(row).toMatchObject({
        lifecycle_state: 'disabled',
        disabled_at: PREPARED_AT,
        retired_at: PREPARED_AT,
      });
    }
    expect(outboxStatus()).toBe('succeeded');
    for (const index of publication.indexes) {
      await expect(verify(index.virtualBucket)).resolves.toMatchObject({ done: true });
    }
  });

  it('mirrors a partial write already left apart converge on the earlier time', async () => {
    // An earlier run (the run's clock as the time) retired the source at 100, the target later.
    source.exec(
      `UPDATE lookup_identifiers SET lifecycle_state = 'disabled', runtime_route_status = 'disabled',
         disabled_at = 100, retired_at = 100, updated_at = 100`
    );
    target.exec(
      `UPDATE lookup_identifiers SET lifecycle_state = 'disabled', runtime_route_status = 'disabled',
         disabled_at = 200, retired_at = 200, updated_at = 200`
    );

    await expect((await coordinator(300)).remove(publication)).resolves.toMatchObject({
      status: 201,
    });
    expect(routeRows(target)).toEqual(routeRows(source));
    for (const row of routeRows(source) as Array<Record<string, unknown>>) {
      expect(row).toMatchObject({ disabled_at: PREPARED_AT, retired_at: PREPARED_AT });
    }
    expect(outboxStatus()).toBe('succeeded');
    for (const index of publication.indexes) {
      await expect(verify(index.virtualBucket)).resolves.toMatchObject({ done: true });
    }
  });

  it('a read through the adapter refuses mirrors that differ, with the error a direct read gives', async () => {
    target.exec(`UPDATE lookup_identifiers SET updated_at = 7`);
    const virtualBucket = publication.indexes[0].virtualBucket;
    const lookup = await (await createLookupBucketWriteResolver(env()))(virtualBucket);
    const sql = `SELECT updated_at FROM lookup_identifiers WHERE virtual_bucket = ? LIMIT 1`;

    const direct = await lookup
      .withSession('first-primary')
      .prepare(sql)
      .bind(virtualBucket)
      .first()
      .then(
        () => null,
        (error: unknown) => error
      );
    expect(direct).toBeInstanceOf(Error);
    expect((direct as Error).message).toBe('lookup_write_reflection_mismatch');

    const adapter = noRetryDatabaseAdapter(lookup, 'account-directory-lookup');
    const failure = await adapter.queryOne(sql, [virtualBucket]).then(
      () => null,
      (error: unknown) => error
    );
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toBe((direct as Error).message);
    expect((failure as Error).constructor).toBe((direct as Error).constructor);

    // Identical mirrors still read through.
    target.exec(`UPDATE lookup_identifiers SET updated_at = 1`);
    await expect(adapter.queryOne(sql, [virtualBucket])).resolves.toEqual({ updated_at: 1 });
  });
});
