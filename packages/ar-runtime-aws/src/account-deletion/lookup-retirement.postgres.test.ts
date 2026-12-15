// (xi) Lookup retirement on a real PostgreSQL with the lookup migration stream and two
// connections: an account deletion's T1 (the retiring upsert) against a revival of the same
// route row, and against a reservation racing it. The statements are the production builders of
// the Workers lookup writers, run through a minimal D1 shim over each connection.
//   - T1 holds the row: the revival waits, then finds the row retired and changes nothing.
//   - The revival holds the row: T1 waits, then retires the revived row.
//   - A reservation racing an uncommitted T1 (row absent) wins only the claim; the revival it
//     would need after T1 commits changes nothing.
//   - A reservation after T1 committed is refused for the deleted account, and still open to
//     another account.
// Runs only with AUTHRIM_AWS_TEST_DATABASE_URL.
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { Client } from 'pg';
import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import {
  createLookupBlindIndex,
  type AccountDirectoryPublication,
  type LookupBlindIndex,
} from '@authrim/ar-lib-core';
import { renderPortableMigrationSql } from '../../../ar-lib-core/src/migrations/sql-portability';
import { reviveRemovedIdentifierStatement } from '../../../ar-management/src/account-directory-coordinator';
import { retireAccountIndex } from '../../../ar-management/src/account-directory-removal';
import { InitialAccountIdentifierReservationService } from '../../../ar-management/src/account-directory-reservation';
import { freshInstallMigrationFiles } from '../migrations/fresh-install-files';
import { dropTestDatabase } from '../__tests__/postgres-test-database';

const databaseUrl = process.env.AUTHRIM_AWS_TEST_DATABASE_URL;
const TENANT = 'tenant-a';
const ACCOUNT = 'account-a';
const KEY = { generation: 1, secret: '0123456789abcdef0123456789abcdef' };
const ROUTE = {
  schemaVersion: 1,
  accountRouteGeneration: 1,
  residencyPolicyId: 'default-policy',
  targets: [
    {
      dataRole: 'tenant_core/users' as const,
      residencyPartition: 'default',
      shardId: 'users-1',
      bindingRef: 'TDB_USERS_1',
      requiredBindingRouteGeneration: 1,
    },
    {
      dataRole: 'tenant_pii' as const,
      residencyPartition: 'default',
      shardId: 'pii-1',
      bindingRef: 'TDB_PII_1',
      requiredBindingRouteGeneration: 1,
    },
  ],
};

/** The D1 calls the lookup writers make, over one pg connection (`?` → `$n`). */
function d1(client: Client): D1Database & D1DatabaseSession {
  const positional = (sql: string) => {
    let n = 0;
    return sql.replace(/\?/gu, () => `$${++n}`);
  };
  const statement = (sql: string, values: unknown[] = []) => ({
    bind: (...next: unknown[]) => statement(sql, next),
    async run() {
      const result = await client.query(positional(sql), values);
      return { success: true, results: [], meta: { changes: result.rowCount ?? 0 } };
    },
    async first<T>() {
      const result = await client.query(positional(sql), values);
      return (result.rows[0] as T | undefined) ?? null;
    },
    async all<T>() {
      const result = await client.query(positional(sql), values);
      return { success: true, results: result.rows as T[], meta: { changes: 0 } };
    },
  });
  const session = {
    prepare: (sql: string) => statement(sql),
    withSession: () => session,
    getBookmark: () => null,
  };
  return session as unknown as D1Database & D1DatabaseSession;
}

(databaseUrl ? describe : describe.skip)('Lookup retirement vs revival on PostgreSQL (xi)', () => {
  const name = `aws_lookup_retire_${randomUUID().replaceAll('-', '')}`;
  let admin: Client;
  let created = false;
  let deletion: Client;
  let writer: Client;
  let email: LookupBlindIndex;
  let accountIndex: LookupBlindIndex;

  function dbUrl(): string {
    const url = new URL(databaseUrl ?? '');
    url.pathname = `/${name}`;
    return url.toString();
  }

  /** Waits until the other connection is blocked on a lock in this database. */
  async function untilBlocked(): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const { rows } = await admin.query<{ n: string }>(
        `SELECT CAST(COUNT(*) AS TEXT) AS n FROM pg_stat_activity
          WHERE datname = $1 AND wait_event_type = 'Lock'`,
        [name]
      );
      if (Number(rows[0].n) > 0) return;
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('the second connection never waited on the route row lock');
  }

  const removal = {
    tenantId: TENANT,
    accountId: ACCOUNT,
    routeProjection: ROUTE,
  };
  function addition(operationId: string, accountId = ACCOUNT): AccountDirectoryPublication {
    return {
      operationId,
      tenantId: TENANT,
      accountId,
      idempotencyKey: operationId,
      routeProjection: ROUTE,
      indexes: [accountIndex, email],
    };
  }

  /** A route row the identifier's earlier removal disabled, and a reservation op-2 holds. */
  async function seedDisabledRouteWithReservation() {
    await writer.query(
      `INSERT INTO lookup_identifiers (
         virtual_bucket, index_kind, normalization_version, hmac_key_generation,
         identifier_blind_digest, tenant_id, account_id, route_schema_version,
         account_route_generation, required_binding_route_generation, residency_policy_id,
         route_projection_json, tenant_lifecycle_state, runtime_route_status,
         lifecycle_state, created_at, updated_at, disabled_at
       ) VALUES ($1, 'email_exact', $2, $3, $4, $5, $6, 1, 1, 1, 'default-policy', $7,
                 'active', 'disabled', 'disabled', 10, 20, 20)`,
      [
        email.virtualBucket,
        email.normalizationVersion,
        email.hmacKeyGeneration,
        email.digest,
        TENANT,
        ACCOUNT,
        JSON.stringify(ROUTE),
      ]
    );
    await seedReservation('op-2');
  }

  async function seedReservation(operationId: string) {
    await writer.query(
      `INSERT INTO lookup_identifier_claims (
         claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
         hmac_key_generation, identifier_blind_digest, claim_id, account_id,
         claim_state, operation_id, lease_expires_at, created_at, updated_at
       ) VALUES ('reservation', $1, $2, 'email_exact', $3, $4, $5, '', $6, 'reserved', $7,
                 100000, 30, 30)`,
      [
        email.virtualBucket,
        TENANT,
        email.normalizationVersion,
        email.hmacKeyGeneration,
        email.digest,
        ACCOUNT,
        operationId,
      ]
    );
  }

  async function route() {
    const { rows } = await writer.query<{
      lifecycle_state: string;
      runtime_route_status: string;
      retired_at: string | null;
    }>(
      `SELECT lifecycle_state, runtime_route_status, CAST(retired_at AS TEXT) AS retired_at
         FROM lookup_identifiers
        WHERE virtual_bucket = $1 AND index_kind = 'email_exact' AND identifier_blind_digest = $2
          AND tenant_id = $3 AND account_id = $4`,
      [email.virtualBucket, email.digest, TENANT, ACCOUNT]
    );
    return rows[0] ?? null;
  }

  async function reservation() {
    const { rows } = await writer.query<{
      account_id: string;
      operation_id: string;
      claim_state: string;
    }>(
      `SELECT account_id, operation_id, claim_state FROM lookup_identifier_claims
        WHERE claim_kind = 'reservation' AND virtual_bucket = $1 AND tenant_id = $2
          AND identifier_blind_digest = $3`,
      [email.virtualBucket, TENANT, email.digest]
    );
    return rows[0] ?? null;
  }

  beforeAll(async () => {
    admin = new Client({ connectionString: databaseUrl });
    await admin.connect();
    await admin.query(`CREATE DATABASE "${name}"`);
    created = true;
    deletion = new Client({ connectionString: dbUrl() });
    writer = new Client({ connectionString: dbUrl() });
    await deletion.connect();
    await writer.connect();
    const directory = new URL('../../../../migrations/lookup/postgresql/', import.meta.url);
    for (const file of freshInstallMigrationFiles(await readdir(directory))) {
      await deletion.query('SET search_path TO public');
      await deletion.query(
        renderPortableMigrationSql(await readFile(new URL(file, directory), 'utf8'), 'postgres')
      );
    }
    email = await createLookupBlindIndex('email_exact', 'person@example.com', KEY);
    accountIndex = await createLookupBlindIndex('account_id', ACCOUNT, KEY);
  });

  beforeEach(async () => {
    await writer.query('DELETE FROM lookup_identifier_claims');
    await writer.query('DELETE FROM lookup_identifiers');
  });

  afterAll(async () => {
    await deletion?.end().catch(() => undefined);
    await writer?.end().catch(() => undefined);
    if (created) await dropTestDatabase(admin, name);
    await admin?.end().catch(() => undefined);
  });

  it('T1 first: the waiting revival finds the row retired and changes nothing', async () => {
    await seedDisabledRouteWithReservation();
    await deletion.query('BEGIN');
    try {
      await retireAccountIndex(d1(deletion), removal, email, 100, 100).run();
      const revival = reviveRemovedIdentifierStatement(d1(writer), addition('op-2'), email, 110)
        .run()
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
      await untilBlocked();
      await deletion.query('COMMIT');
      expect(await revival).toEqual({
        value: expect.objectContaining({ meta: { changes: 0 } }) as unknown,
      });
    } catch (error) {
      await deletion.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    expect(await route()).toEqual({
      lifecycle_state: 'disabled',
      runtime_route_status: 'disabled',
      retired_at: '100',
    });
  });

  it('revival first: the waiting T1 retires the revived row', async () => {
    await seedDisabledRouteWithReservation();
    await writer.query('BEGIN');
    try {
      const revived = await reviveRemovedIdentifierStatement(
        d1(writer),
        addition('op-2'),
        email,
        110
      ).run();
      expect(revived.meta.changes).toBe(1);
      const retirement = retireAccountIndex(d1(deletion), removal, email, 120, 120)
        .run()
        .then(
          (value) => ({ value }),
          (error: unknown) => ({ error })
        );
      await untilBlocked();
      await writer.query('COMMIT');
      expect(await retirement).toEqual({
        value: expect.objectContaining({ meta: { changes: 1 } }) as unknown,
      });
    } catch (error) {
      await writer.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    expect(await route()).toEqual({
      lifecycle_state: 'disabled',
      runtime_route_status: 'disabled',
      retired_at: '120',
    });
  });

  it('a reserve racing an uncommitted T1 wins only the claim; the revival then changes nothing', async () => {
    await deletion.query('BEGIN');
    try {
      await retireAccountIndex(d1(deletion), removal, email, 100, 100).run();
      // The retired row is not visible to the reserve yet (READ COMMITTED): it wins the claim.
      const reservations = new InitialAccountIdentifierReservationService({
        lookupForBucket: async () => d1(writer),
        now: () => 105,
      });
      await expect(reservations.reserve(addition('op-2'))).resolves.toEqual({ reservedCount: 1 });
      await deletion.query('COMMIT');
    } catch (error) {
      await deletion.query('ROLLBACK').catch(() => undefined);
      throw error;
    }
    expect(await reservation()).toEqual({
      account_id: ACCOUNT,
      operation_id: 'op-2',
      claim_state: 'reserved',
    });
    const revived = await reviveRemovedIdentifierStatement(
      d1(writer),
      addition('op-2'),
      email,
      110
    ).run();
    expect(revived.meta.changes).toBe(0);
    expect(await route()).toEqual({
      lifecycle_state: 'disabled',
      runtime_route_status: 'disabled',
      retired_at: '100',
    });
  });

  it('after T1 committed, a reserve is refused for the deleted account and open to another', async () => {
    await retireAccountIndex(d1(deletion), removal, email, 100, 100).run();
    await writer.query(
      `INSERT INTO lookup_identifier_claims (
         claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
         hmac_key_generation, identifier_blind_digest, claim_id, account_id,
         claim_state, operation_id, released_at, created_at, updated_at
       ) VALUES ('reservation', $1, $2, 'email_exact', $3, $4, $5, '', $6, 'released', 'op-1',
                 100, 30, 100)`,
      [
        email.virtualBucket,
        TENANT,
        email.normalizationVersion,
        email.hmacKeyGeneration,
        email.digest,
        ACCOUNT,
      ]
    );
    const reservations = new InitialAccountIdentifierReservationService({
      lookupForBucket: async () => d1(writer),
      now: () => 200,
    });
    await expect(reservations.reserve(addition('op-2'))).rejects.toThrow(
      'directory_identifier_reservation_conflict'
    );
    expect(await reservation()).toEqual({
      account_id: ACCOUNT,
      operation_id: 'op-1',
      claim_state: 'released',
    });
    const other = {
      ...addition('op-3', 'account-b'),
      indexes: [await createLookupBlindIndex('account_id', 'account-b', KEY), email],
    };
    await expect(reservations.reserve(other)).resolves.toEqual({ reservedCount: 1 });
    expect(await reservation()).toEqual({
      account_id: 'account-b',
      operation_id: 'op-3',
      claim_state: 'reserved',
    });
  });
});
