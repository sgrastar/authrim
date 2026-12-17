/**
 * A passkey's route publication after a registration that wrote the passkey and its route row
 * (`prepared`) in one batch, on real SQL: the Core and Lookup baselines on SQLite. The row is
 * written by the enrolment link consumption itself, from buildPasskeyRouteOutboxInput, so the
 * publication must take it as its own; a row left `prepared` by a process that ended part way is
 * published by the recovery, on Cloudflare (the directory cron) and on AWS (the task's stage).
 */
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  consumeEnrolmentLink,
  createLookupBlindIndex,
  deriveEnrolmentPasskeyId,
  generateEnrolmentToken,
  hashEnrolmentToken,
  issueEnrolmentLink,
  passkeyRouteOutboxId,
  readAccountGateSnapshot,
  readEnrolmentLink,
  type AccountDirectoryPublication,
  type AccountStoreResolver,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { AccountDirectoryCoordinator } from '../account-directory-coordinator';
import { InitialAccountIdentifierReservationService } from '../account-directory-reservation';
import { createAwsAdminTaskStages } from '../aws-admin-task';
import {
  createRoutingOutboxProcessor,
  processScheduledPasskeyRouteRecovery,
} from '../directory-scheduled';
import {
  buildPasskeyRouteOutboxInput,
  DEFERRED_ACCOUNT_DIRECTORY,
  PASSKEY_ROUTE_OPERATION_PREFIX,
  publishPasskeyRoute,
  recoverPreparedPasskeyRoutes,
  type PasskeyRoutePublicationInput,
} from '../passkey-route-publication';
import { DatabaseSync, type SQLiteDatabase } from './test-sqlite';

const KEY = { generation: 1, secret: '0123456789abcdef0123456789abcdef' };
const shared = vi.hoisted(() => {
  const state: { lookup: unknown } = { lookup: undefined };
  return state;
});

vi.mock('../lookup-hmac-runtime', () => ({
  loadLookupHmacRuntimeKeys: async () => ({
    readKeys: [{ generation: 1, secret: '0123456789abcdef0123456789abcdef' }],
    writeKeys: [{ generation: 1, secret: '0123456789abcdef0123456789abcdef' }],
  }),
}));
vi.mock('../lookup-bucket-write-route', () => ({
  createLookupBucketWriteResolver: async () => async () => shared.lookup,
}));

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const TENANT = 'tenant-a';
const USER = 'user-a';
const ACCOUNT = `account:${USER}`;
const RP_ID = 'login.example.test';
const CREDENTIAL = 'Y3JlZGVudGlhbC1h';
const IDEMPOTENCY_KEY = `auth-passkey-route:${'c'.repeat(64)}`;
/** Seconds: the time every step of a case reads unless the case moves it. */
const START_SECONDS = 1_800_000_000;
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
      requiredBindingRouteGeneration: 3,
    },
    {
      dataRole: 'tenant_pii' as const,
      residencyPartition: 'default',
      shardId: 'pii-1',
      bindingRef: 'TDB_PII_1',
      requiredBindingRouteGeneration: 3,
    },
  ],
};

type RecordingAdapter = DatabaseAdapter & { statements: string[] };

/** A DatabaseAdapter over SQLite that records each statement it runs. */
function adapterOver(db: SQLiteDatabase): RecordingAdapter {
  const statements: string[] = [];
  const bind = (params: unknown[] = []) =>
    params.map((value) => (value === undefined ? null : value)) as never[];
  const run = (sql: string, params?: unknown[]) => {
    statements.push(sql);
    return Number(db.prepare(sql).run(...bind(params)).changes);
  };
  const adapter = {
    statements,
    query: async (sql: string, params?: unknown[]) => {
      statements.push(sql);
      return db.prepare(sql).all(...bind(params));
    },
    queryOne: async (sql: string, params?: unknown[]) => {
      statements.push(sql);
      return db.prepare(sql).get(...bind(params)) ?? null;
    },
    execute: async (sql: string, params?: unknown[]) => ({
      success: true,
      rowsAffected: run(sql, params),
    }),
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn(adapter),
    batch: async (list: Array<{ sql: string; params?: unknown[] }>) => {
      db.exec('BEGIN');
      try {
        const results = list.map((statement) => ({
          success: true,
          rowsAffected: run(statement.sql, statement.params),
        }));
        db.exec('COMMIT');
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    isHealthy: async () => true,
    getType: () => 'sqlite',
    close: async () => undefined,
  };
  return adapter as unknown as RecordingAdapter;
}

describe('passkey route publication after a registration batch', () => {
  let coreDb: SQLiteDatabase;
  let lookupDb: SQLiteDatabase;
  let core: RecordingAdapter;
  let lookup: RecordingAdapter;
  let clock = START_SECONDS;

  beforeEach(async () => {
    coreDb = new DatabaseSync(':memory:');
    lookupDb = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/core/d1')))
      coreDb.exec(sql);
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1')))
      lookupDb.exec(sql);
    coreDb.exec('PRAGMA foreign_keys = ON');
    lookupDb.exec('PRAGMA foreign_keys = ON');
    core = adapterOver(coreDb);
    lookup = adapterOver(lookupDb);
    shared.lookup = lookup;
    clock = START_SECONDS;
    coreDb
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
           metadata_json, created_at, updated_at, directory_publication_state,
           account_route_generation)
         VALUES (?, ?, 'user', 'active', ?, '{"status":"active"}', 1, 1, 'active', 1)`
      )
      .run(ACCOUNT, TENANT, USER);
    // The account-id base route every identifier addition requires.
    const index = await createLookupBlindIndex('account_id', ACCOUNT, KEY);
    lookupDb
      .prepare(
        `INSERT INTO lookup_identifiers (
           virtual_bucket, index_kind, normalization_version, hmac_key_generation,
           identifier_blind_digest, tenant_id, account_id, route_schema_version,
           account_route_generation, required_binding_route_generation, residency_policy_id,
           route_projection_json, tenant_lifecycle_state, runtime_route_status,
           lifecycle_state, created_at, updated_at
         ) VALUES (?, 'account_id', ?, ?, ?, ?, ?, 1, 1, 3, 'default-policy',
                   ?, 'active', 'active', 'active', 1, 1)`
      )
      .run(
        index.virtualBucket,
        index.normalizationVersion,
        index.hmacKeyGeneration,
        index.digest,
        TENANT,
        ACCOUNT,
        JSON.stringify(ROUTE)
      );
    lookupDb
      .prepare(
        `UPDATE lookup_bucket_counters
            SET estimated_active_identifier_count = estimated_active_identifier_count + 1
          WHERE virtual_bucket = ?`
      )
      .run(index.virtualBucket);
  });

  afterEach(() => {
    coreDb.close();
    lookupDb.close();
  });

  const coordinator = () =>
    new AccountDirectoryCoordinator({
      tenantCore: core,
      lookupForBucket: async () => lookup,
      now: () => clock,
    });
  const directory = () => ({
    publishAccountDirectory: (publication: AccountDirectoryPublication) =>
      coordinator().publish(publication),
  });
  const dependencies = (overrides: Partial<Parameters<typeof publishPasskeyRoute>[2]> = {}) => ({
    tenantCoreUsers: core,
    lookupForBucket: async () => lookup,
    directory: directory(),
    now: () => clock,
    ...overrides,
  });

  /**
   * An administrator's link, consumed with a passkey: the batch writes the passkey and its route
   * row `prepared` (built by buildPasskeyRouteOutboxInput), and nothing publishes it yet.
   */
  async function registerThroughLink(): Promise<PasskeyRoutePublicationInput> {
    const nowMs = clock * 1000;
    const token = generateEnrolmentToken();
    const account = await readAccountGateSnapshot(core, TENANT, USER);
    if (!account) throw new Error('test account missing');
    const issued = await issueEnrolmentLink(core, {
      tenantId: TENANT,
      userId: USER,
      operationId: `issue-${crypto.randomUUID()}`,
      now: nowMs,
      ttlSeconds: 3600,
      tokenSha256: await hashEnrolmentToken(token),
      issuedBy: 'admin-1',
      issuerEnvironmentId: 'env-1',
      allowAdditional: false,
      loginOrigin: `https://${RP_ID}`,
      rpId: RP_ID,
      observed: { account, link: await readEnrolmentLink(core, TENANT, USER) },
    });
    if (!issued.ok) throw new Error(`issue refused: ${issued.reason}`);
    const operationId = crypto.randomUUID();
    const passkeyId = await deriveEnrolmentPasskeyId(TENANT, USER, operationId);
    const outbox = await buildPasskeyRouteOutboxInput(
      {} as Env,
      {
        tenantId: TENANT,
        accountId: ACCOUNT,
        userId: USER,
        passkeyId,
        credentialId: CREDENTIAL,
        rpId: RP_ID,
        idempotencyKey: IDEMPOTENCY_KEY,
        routeProjection: ROUTE,
        accountRouteGeneration: account.accountRouteGeneration,
        now: nowMs,
      },
      core
    );
    const consumed = await consumeEnrolmentLink(core, {
      tenantId: TENANT,
      userId: USER,
      operationId,
      token,
      now: nowMs + 1,
      minIssuedAtMs: 0,
      observed: {
        account: (await readAccountGateSnapshot(core, TENANT, USER))!,
        link: await readEnrolmentLink(core, TENANT, USER),
      },
      passkey: { credentialId: CREDENTIAL, publicKey: 'cHVibGljLWtleQ==', counter: 0 },
      outbox,
    });
    if (!consumed.ok) throw new Error(`consume refused: ${consumed.reason}`);
    expect(consumed.passkeyId).toBe(passkeyId);
    expect(outbox.id).toBe(passkeyRouteOutboxId(passkeyId));
    return {
      operationId: outbox.operationId,
      idempotencyKey: IDEMPOTENCY_KEY,
      tenantId: TENANT,
      accountId: ACCOUNT,
      userId: USER,
      passkeyId,
      credentialId: CREDENTIAL,
      rpId: RP_ID,
      routeProjection: ROUTE,
    };
  }

  const outboxRows = () =>
    coreDb
      .prepare(
        `SELECT id, status, payload_json FROM core_event_outbox
          WHERE outbox_kind = 'account_routing' AND event_type = 'identifier_added'`
      )
      .all() as Array<{ id: string; status: string; payload_json: string }>;
  const outboxInserts = () =>
    core.statements.filter((sql) => /INSERT INTO core_event_outbox/u.test(sql)).length;
  const passkeyRoutes = () =>
    Number(
      (
        lookupDb
          .prepare(
            `SELECT COUNT(*) AS n FROM lookup_identifiers
              WHERE index_kind = 'external_subject' AND account_id = ?
                AND lifecycle_state = 'active'`
          )
          .get(ACCOUNT) as { n: number }
      ).n
    );

  it('keeps every LIKE pattern of the recovery under the 50 bytes D1 accepts', () => {
    expect(new TextEncoder().encode(`${PASSKEY_ROUTE_OPERATION_PREFIX}%`).length).toBeLessThan(50);
  });

  it('takes the row the registration batch wrote as its own: no second row, published', async () => {
    const input = await registerThroughLink();
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'prepared' })]);
    const insertsBefore = outboxInserts();

    await expect(publishPasskeyRoute({} as Env, input, dependencies())).resolves.toMatchObject({
      status: 201,
      operationId: input.operationId,
      accountId: ACCOUNT,
    });
    expect(outboxInserts()).toBe(insertsBefore);
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(passkeyRoutes()).toBe(1);
  });

  it.each(['prepared', 'pending', 'leased', 'retry'])(
    'publishes from a %s row without writing the row again',
    async (status) => {
      const input = await registerThroughLink();
      coreDb.prepare('UPDATE core_event_outbox SET status = ?').run(status);
      const insertsBefore = outboxInserts();
      const result = await publishPasskeyRoute({} as Env, input, dependencies());
      expect(result.status).toBe(201);
      expect(outboxInserts()).toBe(insertsBefore);
      expect(outboxRows()).toHaveLength(1);
      expect(passkeyRoutes()).toBe(1);
    }
  );

  it('refuses a row with another payload and never overwrites it', async () => {
    const input = await registerThroughLink();
    const [row] = outboxRows();
    const tampered = JSON.stringify({
      ...(JSON.parse(row.payload_json) as Record<string, unknown>),
      idempotencyKey: `auth-passkey-route:${'d'.repeat(64)}`,
    });
    coreDb.prepare('UPDATE core_event_outbox SET payload_json = ?').run(tampered);
    await expect(publishPasskeyRoute({} as Env, input, dependencies())).rejects.toThrow(
      'account_identifier_addition_outbox_conflict'
    );
    expect(outboxRows()).toEqual([{ id: row.id, status: 'prepared', payload_json: tampered }]);
    expect(passkeyRoutes()).toBe(0);
  });

  it('recovers a row left prepared after the batch (nothing reserved yet)', async () => {
    await registerThroughLink();
    // Too young: the registration may still be publishing it.
    expect(
      await recoverPreparedPasskeyRoutes({} as Env, dependencies(), { limit: 10 })
    ).toMatchObject({ published: 0, pending: 0, deleted: 0, failed: 0 });
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'prepared' })]);

    clock += 61;
    expect(await recoverPreparedPasskeyRoutes({} as Env, dependencies(), { limit: 10 })).toEqual({
      published: 1,
      pending: 0,
      deleted: 0,
      failed: 0,
      more: false,
    });
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(passkeyRoutes()).toBe(1);
  });

  it('recovers a row left prepared after its reservation was taken', async () => {
    await registerThroughLink();
    const [row] = outboxRows();
    await new InitialAccountIdentifierReservationService({
      lookupForBucket: async () => lookup,
      now: () => clock,
    }).reserve(JSON.parse(row.payload_json) as AccountDirectoryPublication);

    clock += 61;
    expect(
      await recoverPreparedPasskeyRoutes({} as Env, dependencies(), { limit: 10 })
    ).toMatchObject({ published: 1, failed: 0 });
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(passkeyRoutes()).toBe(1);
  });

  it('leaves the row pending when the directory fails, and the routing job publishes it', async () => {
    await registerThroughLink();
    clock += 61;
    const failing = { publishAccountDirectory: vi.fn(async () => Promise.reject(new Error('x'))) };
    expect(
      await recoverPreparedPasskeyRoutes({} as Env, dependencies({ directory: failing }), {
        limit: 10,
      })
    ).toMatchObject({ published: 0, pending: 1 });
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'pending' })]);

    const env = {
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      TDB_USERS_1: core,
      CONTROL: {
        listAccountDirectorySourceShards: vi.fn(async () => [
          { shardId: 'users-1', bindingRef: 'TDB_USERS_1', routeGeneration: 3 },
        ]),
      },
    } as unknown as Env;
    await createRoutingOutboxProcessor(env)({
      adapter: lookup,
      jobClass: 'routing_outbox',
      cursor: { after_shard_id: null },
      rowLimit: 10,
      deadlineMs: clock * 1000 + 60_000,
      ownerId: 'routing-test',
      fencingToken: 0,
      nowMs: () => clock * 1000,
    });
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'succeeded' })]);
    expect(passkeyRoutes()).toBe(1);
  });

  it('deletes a prepared row whose passkey is gone, and only that row', async () => {
    const orphan = await registerThroughLink();
    coreDb.prepare('DELETE FROM passkeys WHERE id = ?').run(orphan.passkeyId);
    // A second user's registration, whose passkey still exists, on the same database.
    coreDb
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
           metadata_json, created_at, updated_at, directory_publication_state,
           account_route_generation)
         VALUES ('account:user-b', ?, 'user', 'active', 'user-b', NULL, 1, 1, 'active', 1)`
      )
      .run(TENANT);
    coreDb
      .prepare(
        `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, rp_id, public_key, counter,
           created_at)
         VALUES ('passkey-b', ?, 'user-b', 'Y3JlZC1i', ?, 'pk', 0, 1)`
      )
      .run(TENANT, RP_ID);
    coreDb
      .prepare(
        `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, topic, event_type,
           subject_type, subject_id, operation_id, route_generation, route_schema_version,
           hmac_key_generation, payload_json, status, attempt_count, created_at, updated_at)
         VALUES ('account-routing:passkey-route-passkey-b', ?, 'account_routing',
           'account.routing', 'identifier_added', 'account', 'account:user-b',
           'passkey-route-passkey-b', 1, 1, 1, '{}', 'prepared', 0, ?, ?)`
      )
      .run(TENANT, clock, clock);

    clock += 61;
    const result = await recoverPreparedPasskeyRoutes({} as Env, dependencies(), { limit: 10 });
    // The orphan is deleted; the other row (an unreadable payload here) fails and stays.
    expect(result).toMatchObject({ deleted: 1, failed: 1, published: 0 });
    expect(outboxRows()).toEqual([
      expect.objectContaining({
        id: 'account-routing:passkey-route-passkey-b',
        status: 'prepared',
      }),
    ]);
  });

  it('moves a failing row behind the others, so rows past a page of failures are still reached', async () => {
    const healthy = await registerThroughLink();
    coreDb
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
           metadata_json, created_at, updated_at, directory_publication_state,
           account_route_generation)
         VALUES ('account:user-b', ?, 'user', 'active', 'user-b', NULL, 1, 1, 'active', 1)`
      )
      .run(TENANT);
    // More rows that cannot be published (an unreadable payload) than one run takes, all older
    // than the healthy row.
    const failing = ['b1', 'b2', 'b3'];
    for (const id of failing) {
      coreDb
        .prepare(
          `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, rp_id, public_key,
             counter, created_at)
           VALUES (?, ?, 'user-b', ?, ?, 'pk', 0, 1)`
        )
        .run(`passkey-${id}`, TENANT, `Y3JlZC0${id}`, RP_ID);
      coreDb
        .prepare(
          `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, topic, event_type,
             subject_type, subject_id, operation_id, route_generation, route_schema_version,
             hmac_key_generation, payload_json, status, attempt_count, created_at, updated_at)
           VALUES (?, ?, 'account_routing', 'account.routing', 'identifier_added', 'account',
             'account:user-b', ?, 1, 1, 1, '{}', 'prepared', 0, ?, ?)`
        )
        .run(
          `account-routing:passkey-route-passkey-${id}`,
          TENANT,
          `passkey-route-passkey-${id}`,
          clock - 10,
          clock - 10
        );
    }

    clock += 61;
    const first = await recoverPreparedPasskeyRoutes({} as Env, dependencies(), { limit: 3 });
    expect(first).toMatchObject({ published: 0, failed: 3, more: true });
    const failed = coreDb
      .prepare(
        `SELECT status, attempt_count, updated_at, last_error_code FROM core_event_outbox
          WHERE subject_id = 'account:user-b' ORDER BY id`
      )
      .all() as Array<Record<string, unknown>>;
    // Still prepared (a publication can still take them over), tried once, moved to now, with a
    // code and no message.
    expect(failed).toEqual(
      failing.map(() => ({
        status: 'prepared',
        attempt_count: 1,
        updated_at: clock,
        last_error_code: 'passkey_route_recovery_row_invalid',
      }))
    );

    clock += 1;
    const second = await recoverPreparedPasskeyRoutes({} as Env, dependencies(), { limit: 3 });
    expect(second).toMatchObject({ published: 1 });
    expect(
      outboxRows().find((row) => row.id === passkeyRouteOutboxId(healthy.passkeyId))
    ).toMatchObject({ status: 'succeeded' });
    expect(passkeyRoutes()).toBe(1);
  });

  it('never deletes a row whose passkey exists, even while it cannot be published', async () => {
    await registerThroughLink();
    const [row] = outboxRows();
    coreDb.prepare('UPDATE core_event_outbox SET payload_json = ?').run('{"v":0}');
    clock += 61;
    expect(
      await recoverPreparedPasskeyRoutes({} as Env, dependencies(), { limit: 10 })
    ).toMatchObject({ deleted: 0, failed: 1 });
    expect(outboxRows()).toEqual([expect.objectContaining({ id: row.id, status: 'prepared' })]);
  });

  it('stops before a row once asked to, and reports that rows remain', async () => {
    await registerThroughLink();
    clock += 61;
    expect(
      await recoverPreparedPasskeyRoutes({} as Env, dependencies(), {
        limit: 10,
        shouldStop: () => true,
      })
    ).toEqual({ published: 0, pending: 0, deleted: 0, failed: 0, more: true });
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'prepared' })]);
  });

  it('is run by the Cloudflare directory cron over the source shards, deferring to routing without a directory', async () => {
    await registerThroughLink();
    clock += 61;
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const env = {
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      TDB_USERS_1: core,
      CONTROL: {
        listAccountDirectorySourceShards: vi.fn(async () => [
          { shardId: 'users-1', bindingRef: 'TDB_USERS_1', routeGeneration: 3 },
        ]),
      },
    } as unknown as Env;
    expect(
      await processScheduledPasskeyRouteRecovery(env, log, { now: () => clock })
    ).toMatchObject({ pending: 1, failed: 0 });
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'pending' })]);
    expect(env.CONTROL!.listAccountDirectorySourceShards).toHaveBeenCalledWith({
      afterShardId: null,
      limit: 16,
    });
  });

  describe('the Cloudflare cron does bounded work per run', () => {
    const SHARDS = 20;
    const INTERVAL_MS = 2 * 60 * 1000;
    const log = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() });

    /** Empty account shards, each its own binding, and which of them a run looked at. */
    function shardWorld(onQuery: () => void = () => undefined) {
      const adapters = Array.from({ length: SHARDS }, () => {
        const adapter = adapterOver(coreDb);
        const query = adapter.query.bind(adapter);
        adapter.query = async (...args: Parameters<typeof query>) => {
          onQuery();
          return query(...args);
        };
        return adapter;
      });
      const shards = adapters.map((_, index) => ({
        shardId: `users-${String(index).padStart(2, '0')}`,
        bindingRef: `TDB_USERS_${index}`,
        routeGeneration: 1,
      }));
      const list = vi.fn(async (input: { afterShardId: string | null; limit: number }) => {
        const start =
          input.afterShardId === null
            ? 0
            : shards.findIndex((shard) => shard.shardId === input.afterShardId) + 1;
        return shards.slice(start, start + input.limit);
      });
      const env = {
        AUTHRIM_ENVIRONMENT_NAME: 'test',
        ...Object.fromEntries(adapters.map((adapter, index) => [`TDB_USERS_${index}`, adapter])),
        CONTROL: { listAccountDirectorySourceShards: list },
      } as unknown as Env;
      const examined = () =>
        adapters.flatMap((adapter, index) =>
          adapter.statements.some((sql) => sql.includes("status = 'prepared'")) ? [index] : []
        );
      return { env, examined };
    }

    it('examines at most eight shards, however many are empty', async () => {
      const { env, examined } = shardWorld();
      const result = await processScheduledPasskeyRouteRecovery(env, log(), {
        now: () => clock,
        scheduledTimeMs: 0,
      });
      expect(examined()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      expect(result).toMatchObject({ published: 0, failed: 0, more: true });
    });

    it('starts one shard further on each scheduled run, wrapping round', async () => {
      const runs: number[][] = [];
      for (const run of [1, 15, 19]) {
        const { env, examined } = shardWorld();
        await processScheduledPasskeyRouteRecovery(env, log(), {
          now: () => clock,
          scheduledTimeMs: run * INTERVAL_MS + 5_000,
        });
        runs.push(examined());
      }
      expect(runs).toEqual([
        [1, 2, 3, 4, 5, 6, 7, 8],
        [0, 1, 2, 15, 16, 17, 18, 19],
        [0, 1, 2, 3, 4, 5, 6, 19],
      ]);
    });

    it('lets every shard be the first one examined, even when one shard uses up each run', async () => {
      const first: number[] = [];
      for (let run = 0; run < SHARDS; run += 1) {
        let elapsedMs = 0;
        // The first shard read of a run spends the whole budget.
        const { env, examined } = shardWorld(() => {
          elapsedMs += 6_000;
        });
        await processScheduledPasskeyRouteRecovery(env, log(), {
          now: () => clock,
          scheduledTimeMs: run * INTERVAL_MS,
          clock: () => elapsedMs,
        });
        first.push(...examined());
      }
      expect(first).toEqual(Array.from({ length: SHARDS }, (_, index) => index));
    });

    it('does not count a slow shard listing against the time for the rows', async () => {
      let elapsedMs = 0;
      const { env, examined } = shardWorld();
      type List = (input: { afterShardId: string | null; limit: number }) => Promise<unknown[]>;
      const control = (env as unknown as { CONTROL: { listAccountDirectorySourceShards: List } })
        .CONTROL;
      const list = control.listAccountDirectorySourceShards;
      control.listAccountDirectorySourceShards = async (input) => {
        elapsedMs += 4_000;
        return list(input);
      };
      await processScheduledPasskeyRouteRecovery(env, log(), {
        now: () => clock,
        scheduledTimeMs: 0,
        clock: () => elapsedMs,
      });
      // The listing is read whole however long it takes, and the rows' budget starts after it.
      expect(examined()).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
      const late = shardWorld();
      await processScheduledPasskeyRouteRecovery(late.env, log(), {
        now: () => clock,
        scheduledTimeMs: 15 * INTERVAL_MS,
        clock: () => elapsedMs,
      });
      expect(late.examined()).toEqual([0, 1, 2, 15, 16, 17, 18, 19]);
    });

    it('takes no new shard once its time budget is spent', async () => {
      let elapsedMs = 0;
      // Every shard's read takes three seconds of the five-second budget.
      const { env, examined } = shardWorld(() => {
        elapsedMs += 3_000;
      });
      const result = await processScheduledPasskeyRouteRecovery(env, log(), {
        now: () => clock,
        scheduledTimeMs: 0,
        clock: () => elapsedMs,
      });
      expect(examined()).toEqual([0, 1]);
      expect(result.more).toBe(true);
    });
  });

  it('is run by the AWS task stage over the tenant Core stores, leaving the row for routing', async () => {
    await registerThroughLink();
    const stores: AccountStoreResolver = {
      byBindingRef: (bindingRef) => (bindingRef === 'TDB_USERS_1' ? core : null),
      activeSources: async (_tenantId, dataRole) =>
        dataRole === 'tenant_core/users'
          ? [
              {
                dataRole,
                residencyPartition: 'default',
                shardId: 'users-1',
                bindingRef: 'TDB_USERS_1',
                routeGeneration: 3,
                store: core,
              },
            ]
          : [],
      lookupForBucket: async () => lookup,
    };
    const stages = createAwsAdminTaskStages({
      env: { ACCOUNT_STORES: stores } as unknown as Env,
      tenantId: TENANT,
      state: { get: async () => null, put: async () => undefined },
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    });
    const now = (clock + 61) * 1000;
    expect(
      await stages['credential-publication']({ deadlineMs: now + 60_000, clock: () => now })
    ).toEqual({ units: 1, failed: 0, more: false });
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'pending' })]);
    expect(await stages.position('credential-publication')).toBe('');
  });

  it('builds a deferred directory that leaves the publication to the routing job', async () => {
    const input = await registerThroughLink();
    const result = await publishPasskeyRoute(
      {} as Env,
      input,
      dependencies({ directory: DEFERRED_ACCOUNT_DIRECTORY })
    );
    expect(result.status).toBe(202);
    expect(outboxRows()).toEqual([expect.objectContaining({ status: 'pending' })]);
  });
});
