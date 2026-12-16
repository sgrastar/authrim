import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from './test-sqlite';
import { fileURLToPath } from 'node:url';
import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import {
  accountDirectoryRemovalOutboxId,
  createLookupBlindIndex,
  type AccountDirectoryRemovalPublication,
} from '@authrim/ar-lib-core';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { AccountDirectoryRemovalCoordinator } from '../account-directory-removal';
import { InitialAccountIdentifierReservationService } from '../account-directory-reservation';
import { withLostResponse } from './helpers/lost-response-d1';
import { countingSessions } from './helpers/session-count-d1';

type SqlValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const KEY = { generation: 1, secret: '0123456789abcdef0123456789abcdef' };

function sqlValues(values: unknown[]): SqlValue[] {
  return values.map((value) => {
    if (
      typeof value === 'string' ||
      typeof value === 'number' ||
      value === null ||
      value instanceof Uint8Array
    ) {
      return value;
    }
    throw new Error('unsupported_sqlite_test_value');
  });
}

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly values: SqlValue[]
  ) {}

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.values) as T | undefined) ?? null;
  }

  async run() {
    return this.executeRun();
  }

  executeRun() {
    const result = this.statement.run(...this.values);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
  }
}

class UnboundStatement {
  constructor(
    private readonly sql: string,
    private readonly database: DatabaseSync
  ) {}

  bind(...values: unknown[]): BoundStatement {
    return new BoundStatement(this.database.prepare(this.sql), sqlValues(values));
  }
}

class SqliteD1 {
  constructor(private readonly database: DatabaseSync) {}

  private session(constraint: string): D1DatabaseSession {
    if (constraint !== 'first-primary') throw new Error('primary_session_required');
    return {
      prepare: (sql: string) => new UnboundStatement(sql, this.database),
      batch: async (statements: unknown[]) => this.batch(statements),
      getBookmark: () => null,
    } as unknown as D1DatabaseSession;
  }

  readonly binding = {
    prepare: (sql: string) => new UnboundStatement(sql, this.database),
    batch: async (statements: unknown[]) => this.batch(statements),
    withSession: (constraint: string) => this.session(constraint),
  } as unknown as D1Database;

  private async batch(statements: unknown[]) {
    this.database.exec('BEGIN IMMEDIATE');
    try {
      const results = statements.map((statement) => {
        if (!(statement instanceof BoundStatement)) throw new Error('invalid_test_statement');
        return statement.executeRun();
      });
      this.database.exec('COMMIT');
      return results;
    } catch (error) {
      this.database.exec('ROLLBACK');
      throw error;
    }
  }
}

async function removal(scope: 'account' | 'identifier' = 'account', email = 'person@example.com') {
  const accountIndex = await createLookupBlindIndex('account_id', 'account-a', KEY);
  const emailIndex = await createLookupBlindIndex('email_exact', email, KEY);
  const publication: AccountDirectoryRemovalPublication = {
    operationId: `remove-${scope}`,
    tenantId: 'tenant-a',
    accountId: 'account-a',
    idempotencyKey: `remove-${scope}`,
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
    scope,
    indexes: scope === 'account' ? [accountIndex, emailIndex] : [emailIndex],
  };
  return { publication, accountIndex, emailIndex };
}

describe('AccountDirectoryRemovalCoordinator', () => {
  let tenantDatabase: DatabaseSync;
  let lookupDatabase: DatabaseSync;
  let tenant: SqliteD1;
  let lookup: SqliteD1;

  beforeEach(() => {
    tenantDatabase = new DatabaseSync(':memory:');
    lookupDatabase = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/core/d1'))) {
      tenantDatabase.exec(sql);
    }
    tenantDatabase.exec('PRAGMA foreign_keys = ON');
    tenantDatabase.exec(
      `INSERT INTO identity_accounts (
         id, tenant_id, account_type, lifecycle_state, created_at, updated_at
       ) VALUES ('account-a', 'tenant-a', 'person', 'active', 1, 1);`
    );
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1'))) {
      lookupDatabase.exec(sql);
    }
    lookupDatabase.exec('PRAGMA foreign_keys = ON');
    tenant = new SqliteD1(tenantDatabase);
    lookup = new SqliteD1(lookupDatabase);
  });

  afterEach(() => {
    tenantDatabase.close();
    lookupDatabase.close();
  });

  async function seed(input: Awaited<ReturnType<typeof removal>>, status = 'pending') {
    tenantDatabase
      .prepare(
        `UPDATE identity_accounts SET lifecycle_state = ?, directory_publication_state = ?
          WHERE id = 'account-a'`
      )
      .run(
        input.publication.scope === 'account' ? 'deleting' : 'active',
        input.publication.scope === 'account' ? 'disabled' : 'active'
      );
    tenantDatabase
      .prepare(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, lease_owner, lease_expires_at, created_at, updated_at
         ) VALUES (?, 'tenant-a', 'account_routing', 'account.routing', ?, 'account', 'account-a', 1, 1, 1, ?, ?, 1, ?, ?, 1, 1)`
      )
      .run(
        accountDirectoryRemovalOutboxId(input.publication.operationId),
        input.publication.scope === 'account' ? 'account_deleted' : 'identifier_removed',
        JSON.stringify(input.publication),
        status,
        status === 'leased' ? 'owner-a' : null,
        status === 'leased' ? 200 : null
      );
    for (const index of input.publication.indexes) {
      lookupDatabase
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
          JSON.stringify(input.publication.routeProjection)
        );
      lookupDatabase
        .prepare(
          `UPDATE lookup_bucket_counters
              SET estimated_active_identifier_count = estimated_active_identifier_count + 1
            WHERE virtual_bucket = ?`
        )
        .run(index.virtualBucket);
      if (index.indexKind !== 'account_id') {
        lookupDatabase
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
  }

  function coordinator(now = 100) {
    return new AccountDirectoryRemovalCoordinator({
      tenantCore: tenant.binding,
      lookupForBucket: async () => lookup.binding,
      now: () => now,
    });
  }

  const routeRows = () =>
    lookupDatabase
      .prepare(
        `SELECT index_kind, lifecycle_state, runtime_route_status, disabled_at, retired_at
           FROM lookup_identifiers ORDER BY index_kind`
      )
      .all();

  it('disables every account index, releases reservations, and completes the outbox', async () => {
    const input = await removal();
    await seed(input);

    await expect(coordinator().remove(input.publication)).resolves.toMatchObject({ status: 201 });
    expect(
      lookupDatabase
        .prepare(`SELECT DISTINCT lifecycle_state, runtime_route_status FROM lookup_identifiers`)
        .all()
    ).toEqual([{ lifecycle_state: 'disabled', runtime_route_status: 'disabled' }]);
    expect(
      lookupDatabase
        .prepare(
          `SELECT claim_state FROM lookup_identifier_claims WHERE claim_kind = 'reservation'`
        )
        .get()
    ).toEqual({ claim_state: 'released' });
    expect(
      tenantDatabase
        .prepare(`SELECT status FROM core_event_outbox WHERE outbox_kind = 'account_routing'`)
        .get()
    ).toEqual({
      status: 'succeeded',
    });
  });

  it('supports exact identifier unlink while the account remains active', async () => {
    const input = await removal('identifier');
    await seed(input);

    await expect(coordinator().remove(input.publication)).resolves.toMatchObject({ status: 201 });
    expect(tenantDatabase.prepare(`SELECT lifecycle_state FROM identity_accounts`).get()).toEqual({
      lifecycle_state: 'active',
    });
  });

  it('rejects a stale scheduled claim before changing Lookup state', async () => {
    const input = await removal();
    await seed(input, 'leased');

    await expect(
      coordinator().remove(input.publication, { ownerId: 'stale-owner', fencingToken: 1 })
    ).rejects.toThrow('directory_removal_outbox_stale_lease');
    expect(
      lookupDatabase.prepare(`SELECT DISTINCT lifecycle_state FROM lookup_identifiers`).all()
    ).toEqual([{ lifecycle_state: 'active' }]);
  });

  describe('account-scope retirement (spec §4 T)', () => {
    it('T1 retires every account index, T2 releases the reservation; an unlink does not retire', async () => {
      const input = await removal();
      await seed(input);
      await coordinator().remove(input.publication);
      // The deletion's stored time (its removal row's created_at, 1), not the run's clock.
      expect(routeRows()).toEqual([
        {
          index_kind: 'account_id',
          lifecycle_state: 'disabled',
          runtime_route_status: 'disabled',
          disabled_at: 1,
          retired_at: 1,
        },
        {
          index_kind: 'email_exact',
          lifecycle_state: 'disabled',
          runtime_route_status: 'disabled',
          disabled_at: 1,
          retired_at: 1,
        },
      ]);
      expect(
        lookupDatabase
          .prepare(
            `SELECT SUM(estimated_active_identifier_count) AS count FROM lookup_bucket_counters`
          )
          .get()
      ).toEqual({ count: 0 });
    });

    it('an identifier unlink disables without retiring', async () => {
      const input = await removal('identifier');
      await seed(input);
      await coordinator().remove(input.publication);
      expect(routeRows()).toEqual([
        {
          index_kind: 'email_exact',
          lifecycle_state: 'disabled',
          runtime_route_status: 'disabled',
          disabled_at: 100,
          retired_at: null,
        },
      ]);
    });

    it('writes a retired row for an index whose route row is absent (lost publish, restore)', async () => {
      const input = await removal();
      await seed(input);
      lookupDatabase.exec(`DELETE FROM lookup_identifiers WHERE index_kind = 'account_id'`);
      await coordinator().remove(input.publication);
      expect(routeRows()).toEqual([
        expect.objectContaining({
          index_kind: 'account_id',
          lifecycle_state: 'disabled',
          retired_at: 1,
        }),
        expect.objectContaining({
          index_kind: 'email_exact',
          lifecycle_state: 'disabled',
          retired_at: 1,
        }),
      ]);
      expect(
        lookupDatabase
          .prepare(
            `SELECT route_projection_json FROM lookup_identifiers WHERE index_kind = 'account_id'`
          )
          .get()
      ).toEqual({ route_projection_json: JSON.stringify(input.publication.routeProjection) });
    });

    it('a rerun writes the same stored retirement time', async () => {
      const input = await removal();
      await seed(input);
      await coordinator(100).remove(input.publication);
      await coordinator(200).remove(input.publication);
      expect(
        lookupDatabase
          .prepare(`SELECT DISTINCT retired_at, disabled_at FROM lookup_identifiers`)
          .all()
      ).toEqual([{ retired_at: 1, disabled_at: 1 }]);
    });

    it('a retired row can never be pending or active again (CHECK)', async () => {
      const input = await removal();
      await seed(input);
      await coordinator().remove(input.publication);
      for (const state of ['pending', 'active']) {
        expect(() =>
          lookupDatabase
            .prepare(
              `UPDATE lookup_identifiers SET lifecycle_state = ? WHERE index_kind = 'email_exact'`
            )
            .run(state)
        ).toThrow(/CHECK constraint failed/u);
      }
    });

    it('refuses a reservation of a retired identifier for the deleted account; another account may reserve it', async () => {
      const input = await removal();
      await seed(input);
      await coordinator().remove(input.publication);
      const reservations = new InitialAccountIdentifierReservationService({
        lookupForBucket: async () => lookup.binding,
        now: () => 300,
      });
      const replay = {
        operationId: 'create-a-replay',
        tenantId: 'tenant-a',
        accountId: 'account-a',
        idempotencyKey: 'create-a-replay',
        routeProjection: input.publication.routeProjection,
        indexes: [input.accountIndex, input.emailIndex],
      };
      await expect(reservations.reserve(replay)).rejects.toThrow(
        'directory_identifier_reservation_conflict'
      );
      expect(
        lookupDatabase
          .prepare(
            `SELECT account_id, operation_id, claim_state FROM lookup_identifier_claims
              WHERE claim_kind = 'reservation'`
          )
          .get()
      ).toEqual({ account_id: 'account-a', operation_id: 'create-a', claim_state: 'released' });

      await expect(
        reservations.reserve({
          ...replay,
          operationId: 'create-b',
          idempotencyKey: 'create-b',
          accountId: 'account-b',
          indexes: [await createLookupBlindIndex('account_id', 'account-b', KEY), input.emailIndex],
        })
      ).resolves.toEqual({ reservedCount: 1 });
    });
  });

  it('opens a primary session per Lookup use, also for two indexes in one bucket', async () => {
    // This address shares account-a's virtual bucket under the test key.
    const input = await removal('account', 'person2069@example.com');
    expect(new Set(input.publication.indexes.map((index) => index.virtualBucket)).size).toBe(1);
    await seed(input);
    const tenantCount = countingSessions(tenant.binding);
    const lookupCount = countingSessions(lookup.binding);
    await expect(
      new AccountDirectoryRemovalCoordinator({
        tenantCore: tenantCount.binding,
        lookupForBucket: async () => lookupCount.binding,
        now: () => 100,
      }).remove(input.publication)
    ).resolves.toMatchObject({ status: 201 });
    // As before the store port: one Core session for the removal, one Lookup session per index.
    expect(tenantCount.sessions()).toBe(1);
    expect(lookupCount.sessions()).toBe(2);
  });

  describe('a write whose response is lost is not run again here', () => {
    const failures = [
      ['a transient error', () => new Error('D1_ERROR: Network connection lost')],
      ['a mirrored read mismatch', () => new Error('lookup_write_reflection_mismatch')],
      [
        'a UNIQUE constraint error',
        () => new Error('D1_ERROR: UNIQUE constraint failed: lookup_identifiers.digest'),
      ],
    ] as const;

    it.each(failures)(
      'surfaces %s from a Lookup retirement batch as it is, after one commit',
      async (_name, make) => {
        const input = await removal();
        await seed(input);
        const failure = make();
        // The batch that retires the route (counter and route row): its counter statement.
        const losing = withLostResponse(lookup.binding, 'UPDATE lookup_bucket_counters', failure);
        const remove = new AccountDirectoryRemovalCoordinator({
          tenantCore: tenant.binding,
          lookupForBucket: async () => losing.binding,
          now: () => 100,
        }).remove(input.publication);
        await expect(remove).rejects.toBe(failure);
        expect(losing.commits()).toBe(1);
        // The batch committed: the first index's route is retired, and no reservation released.
        expect(
          lookupDatabase
            .prepare(
              `SELECT COUNT(*) AS retired FROM lookup_identifiers WHERE lifecycle_state = 'disabled'`
            )
            .get()
        ).toEqual({ retired: 1 });
        expect(
          lookupDatabase
            .prepare(
              `SELECT claim_state FROM lookup_identifier_claims WHERE claim_kind = 'reservation'`
            )
            .get()
        ).not.toEqual({ claim_state: 'released' });
      }
    );

    it.each(failures)(
      'surfaces %s from the outbox completion as it is, after one commit',
      async (_name, make) => {
        const input = await removal();
        await seed(input);
        const failure = make();
        const losing = withLostResponse(tenant.binding, "SET status = 'succeeded'", failure);
        const remove = new AccountDirectoryRemovalCoordinator({
          tenantCore: losing.binding,
          lookupForBucket: async () => lookup.binding,
          now: () => 100,
        }).remove(input.publication);
        await expect(remove).rejects.toBe(failure);
        expect(losing.commits()).toBe(1);
      }
    );
  });
});
