import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from './test-sqlite';
import { fileURLToPath } from 'node:url';
import type { D1Database } from '@cloudflare/workers-types';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import type {
  ControlTenantDisasterRecoveryLookupProgress,
  ControlTenantDisasterRecoveryLookupWork,
  ControlTenantDisasterRecoveryTarget,
  Env,
} from '@authrim/ar-lib-core';
import type {
  ControlTenantDisasterRecoveryLookupCheckpointRequest,
  ControlTenantDisasterRecoveryLookupClaimNextRequest,
} from '@authrim/ar-lib-core/control-plane';
import { createLookupBlindIndex, createLookupBlindIndexes } from '@authrim/ar-lib-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  lookup: null as D1Database | null,
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    loadVerifiedLookupBucketAssignmentProvider: vi.fn(async () => ({
      listActiveRanges: () => [
        {
          startBucket: 0,
          endBucket: 4095,
          assignmentGeneration: 1,
          lookupShardId: 'lookup-a',
          bindingRef: 'LOOKUP_A',
        },
      ],
      resolveActiveAssignment: async (virtualBucket: number) => ({
        virtualBucket,
        assignmentGeneration: 1,
        lookupShardId: 'lookup-a',
        bindingRef: 'LOOKUP_A',
        state: 'active' as const,
      }),
    })),
  };
});

vi.mock('../lookup-hmac-runtime', () => ({
  loadLookupHmacRuntimeKeys: vi.fn(async () => ({
    writeKeys: [{ generation: 1, secret: 'x'.repeat(32) }],
    readKeys: [{ generation: 1, secret: 'x'.repeat(32) }],
    state: {
      current: { generation: 1, keyId: 'lookup-a', slot: 'A', fingerprint: 'f'.repeat(64) },
      previous: null,
      rotationState: 'stable',
    },
  })),
}));

vi.mock('../lookup-bucket-write-route', () => ({
  createLookupBucketWriteResolver: vi.fn(async () => async () => {
    if (!mocks.lookup) throw new Error('lookup_test_binding_missing');
    return mocks.lookup;
  }),
}));

import { processTenantDisasterRecoveryLookupReprojection } from '../tenant-disaster-recovery-lookup';

type SqliteValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));

class BoundStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly values: SqliteValue[]
  ) {}

  async first<T>(): Promise<T | null> {
    return (this.statement.get(...this.values) as T | undefined) ?? null;
  }

  async all<T>() {
    return {
      success: true,
      results: this.statement.all(...this.values) as T[],
      meta: { changes: 0 },
    };
  }

  async run() {
    const result = this.statement.run(...this.values);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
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
        throw new Error(`unsupported_test_sqlite_value:${typeof value}`);
      })
    );
  }
}

function d1(database: DatabaseSync): D1Database {
  const session = {
    prepare(sql: string) {
      return new PreparedStatement(database.prepare(sql));
    },
    async batch(statements: BoundStatement[]) {
      database.exec('BEGIN IMMEDIATE');
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        database.exec('COMMIT');
        return results;
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
    },
    getBookmark() {
      return null;
    },
  };
  return {
    ...session,
    withSession() {
      return session;
    },
  } as unknown as D1Database;
}

const targets: ControlTenantDisasterRecoveryTarget[] = [
  {
    shardId: 'users-a',
    dataRole: 'tenant_core/users',
    residencyPartition: 'apac',
    assignmentGeneration: 1,
    shardGeneration: 3,
    bindingRef: 'USERS_A',
    providerDatabaseId: '11111111-1111-4111-8111-111111111111',
    migrationStreamId: 'core-d1',
    releaseId: 'test-release',
    manifestDigest: 'a'.repeat(64),
    restoreConfirmedAt: 1,
    migrationVerifiedAt: 1,
    lookupReprojectedAt: null,
    bindingSmokeVerifiedAt: null,
  },
  {
    shardId: 'pii-a',
    dataRole: 'tenant_pii',
    residencyPartition: 'apac',
    assignmentGeneration: 1,
    shardGeneration: 4,
    bindingRef: 'PII_A',
    providerDatabaseId: '22222222-2222-4222-8222-222222222222',
    migrationStreamId: 'pii-d1',
    releaseId: 'test-release',
    manifestDigest: 'b'.repeat(64),
    restoreConfirmedAt: 1,
    migrationVerifiedAt: 1,
    lookupReprojectedAt: null,
    bindingSmokeVerifiedAt: null,
  },
];

function route() {
  return {
    schemaVersion: 1,
    accountRouteGeneration: 1,
    residencyPolicyId: 'default',
    targets: [
      {
        dataRole: 'tenant_core/users' as const,
        residencyPartition: 'apac',
        shardId: 'users-a',
        bindingRef: 'USERS_A',
        requiredBindingRouteGeneration: 3,
      },
      {
        dataRole: 'tenant_pii' as const,
        residencyPartition: 'apac',
        shardId: 'pii-a',
        bindingRef: 'PII_A',
        requiredBindingRouteGeneration: 4,
      },
    ],
  };
}

async function seedSources(users: DatabaseSync, pii: DatabaseSync): Promise<void> {
  users.exec(`
    CREATE TABLE identity_accounts (
      id TEXT PRIMARY KEY, tenant_id TEXT, lifecycle_state TEXT,
      directory_publication_state TEXT, account_route_generation INTEGER, created_at INTEGER
    );
    CREATE TABLE core_event_outbox (
      id TEXT PRIMARY KEY, tenant_id TEXT, outbox_kind TEXT, subject_id TEXT,
      event_type TEXT, route_generation INTEGER, payload_json TEXT, status TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE TABLE passkeys (
      id TEXT PRIMARY KEY, tenant_id TEXT, user_id TEXT, rp_id TEXT,
      credential_id TEXT, created_at INTEGER
    );
    CREATE TABLE guest_accounts (
      id TEXT PRIMARY KEY, tenant_id TEXT, user_id TEXT, phase TEXT, primary_device_id TEXT,
      primary_resume_credential_hash TEXT, created_at INTEGER
    );
  `);
  const [accountIndex] = await createLookupBlindIndexes('account_id', 'account:user-a', [
    { generation: 1, secret: 'x'.repeat(32) },
  ]);
  const publication = {
    operationId: 'account-create-a',
    tenantId: 'tenant-a',
    accountId: 'account:user-a',
    idempotencyKey: 'account-create-a',
    routeProjection: route(),
    indexes: [accountIndex],
  };
  users
    .prepare(`INSERT INTO identity_accounts VALUES (?, ?, 'active', 'active', 1, 10)`)
    .run('account:user-a', 'tenant-a');
  users
    .prepare(
      `INSERT INTO core_event_outbox VALUES (?, ?, 'account_routing', ?, 'account_created', 1, ?, 'succeeded', 33)`
    )
    .run('outbox-a', 'tenant-a', 'account:user-a', JSON.stringify(publication));
  users
    .prepare(
      `INSERT INTO passkeys VALUES ('passkey-a', 'tenant-a', 'user-a', 'example.com', 'cred-a', 11)`
    )
    .run();

  pii.exec(`
    CREATE TABLE account_pii_records (
      tenant_id TEXT NOT NULL, account_id TEXT NOT NULL, user_id TEXT NOT NULL,
      subject_id TEXT NOT NULL, email TEXT, lifecycle_state TEXT, created_at INTEGER,
      PRIMARY KEY (tenant_id, account_id)
    );
    CREATE TABLE linked_identities (
      id TEXT PRIMARY KEY, tenant_id TEXT, user_id TEXT, provider_id TEXT,
      provider_user_id TEXT, linked_at INTEGER
    );
  `);
  pii
    .prepare(
      `INSERT INTO account_pii_records VALUES (
      'tenant-a', 'account:user-a', 'user-a', 'subject:user-a', ?, 'active', 12
    )`
    )
    .run('user@example.com');
  pii
    .prepare(
      `INSERT INTO linked_identities VALUES (
      'linked-a', 'tenant-a', 'user-a', 'https://idp.example.com', 'subject-a', 13
    )`
    )
    .run();
}

function progress(): ControlTenantDisasterRecoveryLookupProgress {
  return {
    stage: 'cleanup',
    targetIndex: 0,
    afterCreatedAt: 0,
    afterId: '',
    afterRowId: 0,
    projectedRows: 0,
    verifiedRows: 0,
    registryDigestPinned: true,
    leaseActive: false,
  };
}

describe('tenant disaster recovery Lookup reprojection', () => {
  let lookup: DatabaseSync;
  let users: DatabaseSync;
  let pii: DatabaseSync;

  beforeEach(async () => {
    lookup = new DatabaseSync(':memory:');
    users = new DatabaseSync(':memory:');
    pii = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1'))) {
      lookup.exec(sql);
    }
    lookup.exec('PRAGMA foreign_keys = ON;');
    users.exec('PRAGMA foreign_keys = ON;');
    pii.exec('PRAGMA foreign_keys = ON;');
    await seedSources(users, pii);
    mocks.lookup = d1(lookup);
  });

  afterEach(() => {
    lookup.close();
    users.close();
    pii.close();
  });

  it('rebuilds account, email, passkey, and linked-subject routes with bounded checkpoints', async () => {
    const state = progress();
    let completed = false;
    let fencingToken = 0;
    const env = {
      AUTHRIM_ENVIRONMENT_NAME: 'env-test',
      TENANT_RUNTIME_REGISTRY: { get: vi.fn() },
      TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
      LOOKUP_A: mocks.lookup,
      USERS_A: d1(users),
      PII_A: d1(pii),
      CONTROL: {
        claimNextTenantDisasterRecoveryLookupReprojection: vi.fn(async (input) => {
          if (completed) return null;
          fencingToken += 1;
          return {
            operationId: 'tenant-dr-a',
            environmentId: 'env-test',
            tenantId: 'tenant-a',
            pinnedRouteGeneration: 1,
            registryDigest: input.registryDigest,
            lookupShardCount: 1,
            ownerId: input.ownerId,
            fencingToken,
            leaseExpiresAt: Math.floor(Date.now() / 1000) + 120,
            progress: { ...state, leaseActive: undefined },
            targets,
          } as unknown as ControlTenantDisasterRecoveryLookupWork;
        }),
        checkpointTenantDisasterRecoveryLookupReprojection: vi.fn(async (input) => {
          expect(input.stage).toBe(state.stage);
          state.stage = input.nextStage;
          state.targetIndex = input.targetIndex;
          state.afterCreatedAt = input.afterCreatedAt;
          state.afterId = input.afterId;
          state.afterRowId = input.afterRowId;
          state.projectedRows += input.projectedRowsDelta;
          state.verifiedRows += input.verifiedRowsDelta;
          return {} as never;
        }),
        completeTenantDisasterRecoveryLookupReprojection: vi.fn(async () => {
          completed = true;
          return {} as never;
        }),
      },
    } as unknown as Env;

    for (let attempt = 0; attempt < 40 && !completed; attempt += 1) {
      await processTenantDisasterRecoveryLookupReprojection(env);
    }
    expect(completed).toBe(true);
    expect(state.projectedRows).toBe(4);
    expect(state.verifiedRows).toBe(4);
    expect(
      lookup
        .prepare(
          `SELECT COUNT(*) AS count FROM lookup_identifiers WHERE tenant_id = 'tenant-a' AND lifecycle_state = 'active'`
        )
        .get()
    ).toEqual({ count: 4 });
    expect(
      lookup
        .prepare(
          `SELECT SUM(successful_route_publication_count) AS count
             FROM lookup_bucket_counters`
        )
        .get()
    ).toEqual({ count: 4 });
    expect(
      lookup
        .prepare(
          `SELECT COUNT(*) AS count FROM lookup_identifier_claims
            WHERE claim_kind = 'reservation' AND tenant_id = 'tenant-a' AND claim_state = 'committed'`
        )
        .get()
    ).toEqual({ count: 3 });
    expect(
      lookup
        .prepare(
          `SELECT COUNT(*) AS count FROM lookup_identifier_claims
            WHERE claim_kind = 'replacement' AND tenant_id = 'tenant-a'`
        )
        .get()
    ).toEqual({ count: 0 });
  });

  it('rejects an authoritative route that points at a different physical shard', async () => {
    const row = users.prepare(`SELECT payload_json FROM core_event_outbox`).get() as {
      payload_json: string;
    };
    const value = JSON.parse(row.payload_json) as { routeProjection: ReturnType<typeof route> };
    value.routeProjection.targets[0].bindingRef = 'USERS_WRONG';
    users.prepare(`UPDATE core_event_outbox SET payload_json = ?`).run(JSON.stringify(value));

    const state = progress();
    state.stage = 'account_id';
    let fencingToken = 0;
    const env = {
      AUTHRIM_ENVIRONMENT_NAME: 'env-test',
      TENANT_RUNTIME_REGISTRY: { get: vi.fn() },
      TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
      LOOKUP_A: mocks.lookup,
      USERS_A: d1(users),
      PII_A: d1(pii),
      CONTROL: {
        claimNextTenantDisasterRecoveryLookupReprojection: vi.fn(async (input) => ({
          operationId: 'tenant-dr-wrong',
          environmentId: 'env-test',
          tenantId: 'tenant-a',
          pinnedRouteGeneration: 1,
          registryDigest: input.registryDigest,
          lookupShardCount: 1,
          ownerId: input.ownerId,
          fencingToken: ++fencingToken,
          leaseExpiresAt: Math.floor(Date.now() / 1000) + 120,
          progress: { ...state, leaseActive: undefined },
          targets,
        })),
      },
    } as unknown as Env;
    await expect(processTenantDisasterRecoveryLookupReprojection(env)).rejects.toThrow(
      'tenant_dr_lookup_route_mismatch'
    );
  });

  describe('stage retire_deleted (spec §4 T)', () => {
    const KEY = { generation: 1, secret: 'x'.repeat(32) };

    function controlEnv(
      state: ControlTenantDisasterRecoveryLookupProgress,
      done: { value: boolean }
    ) {
      let fencingToken = 0;
      const stages: string[] = [];
      const env = {
        AUTHRIM_ENVIRONMENT_NAME: 'env-test',
        TENANT_RUNTIME_REGISTRY: { get: vi.fn() },
        TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: '{"keys":[]}',
        LOOKUP_A: mocks.lookup,
        USERS_A: d1(users),
        PII_A: d1(pii),
        CONTROL: {
          claimNextTenantDisasterRecoveryLookupReprojection: vi.fn(
            async (input: ControlTenantDisasterRecoveryLookupClaimNextRequest) => {
              if (done.value) return null;
              fencingToken += 1;
              return {
                operationId: 'tenant-dr-a',
                environmentId: 'env-test',
                tenantId: 'tenant-a',
                pinnedRouteGeneration: 1,
                registryDigest: input.registryDigest,
                lookupShardCount: 1,
                ownerId: input.ownerId,
                fencingToken,
                leaseExpiresAt: Math.floor(Date.now() / 1000) + 120,
                progress: { ...state, leaseActive: undefined },
                targets,
              } as unknown as ControlTenantDisasterRecoveryLookupWork;
            }
          ),
          checkpointTenantDisasterRecoveryLookupReprojection: vi.fn(
            async (input: ControlTenantDisasterRecoveryLookupCheckpointRequest) => {
              expect(input.stage).toBe(state.stage);
              if (stages[stages.length - 1] !== input.nextStage) stages.push(input.nextStage);
              state.stage = input.nextStage;
              state.targetIndex = input.targetIndex;
              state.afterCreatedAt = input.afterCreatedAt;
              state.afterId = input.afterId;
              state.afterRowId = input.afterRowId;
              state.projectedRows += input.projectedRowsDelta;
              state.verifiedRows += input.verifiedRowsDelta;
              return {} as never;
            }
          ),
          completeTenantDisasterRecoveryLookupReprojection: vi.fn(async () => {
            done.value = true;
            return {} as never;
          }),
        },
      } as unknown as Env;
      return { env, stages };
    }

    async function seedDeleted() {
      const deletedAccount = await createLookupBlindIndex('account_id', 'account:user-d', KEY);
      const deletedEmail = await createLookupBlindIndex('email_exact', 'gone@example.com', KEY);
      const insertAccount = users.prepare(
        `INSERT INTO identity_accounts VALUES (?, 'tenant-a', ?, 'disabled', 1, ?)`
      );
      const insertOutbox = users.prepare(
        `INSERT INTO core_event_outbox VALUES (?, 'tenant-a', 'account_routing', ?, ?, 1, ?, 'succeeded', 33)`
      );
      // Deleted, with its creation and its account-scope removal publication.
      insertAccount.run('account:user-d', 'deleted', 20);
      insertOutbox.run(
        'outbox-d-created',
        'account:user-d',
        'account_created',
        JSON.stringify({
          operationId: 'account-create-d',
          tenantId: 'tenant-a',
          accountId: 'account:user-d',
          idempotencyKey: 'account-create-d',
          routeProjection: route(),
          indexes: [deletedAccount],
        })
      );
      insertOutbox.run(
        'outbox-d-removed',
        'account:user-d',
        'account_deleted',
        JSON.stringify({
          operationId: 'account-delete-d',
          tenantId: 'tenant-a',
          accountId: 'account:user-d',
          idempotencyKey: 'account-delete-d',
          routeProjection: route(),
          scope: 'account',
          indexes: [deletedAccount, deletedEmail],
        })
      );
      // Being deleted, before any removal row: its current-key account_id index only.
      insertAccount.run('account:user-e', 'deleting', 21);
      insertOutbox.run(
        'outbox-e-created',
        'account:user-e',
        'account_created',
        JSON.stringify({
          operationId: 'account-create-e',
          tenantId: 'tenant-a',
          accountId: 'account:user-e',
          idempotencyKey: 'account-create-e',
          routeProjection: route(),
          indexes: [await createLookupBlindIndex('account_id', 'account:user-e', KEY)],
        })
      );
      // Deleted without ever being published: no publication exists to bring back.
      insertAccount.run('account:user-n', 'deleted', 22);
      // A deletion keeps the account's passkey: it has no route to project (external_core).
      users
        .prepare(
          `INSERT INTO passkeys VALUES ('passkey-d', 'tenant-a', 'user-d', 'example.com', 'cred-d', 12)`
        )
        .run();
    }

    const lookupRows = (accountId: string) =>
      lookup
        .prepare(
          `SELECT index_kind, lifecycle_state, runtime_route_status, retired_at IS NOT NULL AS retired
             FROM lookup_identifiers WHERE tenant_id = 'tenant-a' AND account_id = ?
            ORDER BY index_kind`
        )
        .all(accountId);

    it('retires the deleted accounts before projecting, and the projection and verification skip them', async () => {
      await seedDeleted();
      const state = progress();
      const done = { value: false };
      const { env, stages } = controlEnv(state, done);
      for (let attempt = 0; attempt < 60 && !done.value; attempt += 1) {
        await processTenantDisasterRecoveryLookupReprojection(env);
      }
      expect(done.value).toBe(true);
      expect(stages.slice(0, 3)).toEqual(['cleanup', 'retire_deleted', 'account_id']);
      // The active account's four routes, unchanged by the retirement.
      expect(state.projectedRows).toBe(4);
      expect(state.verifiedRows).toBe(4);
      expect(lookupRows('account:user-d')).toEqual([
        {
          index_kind: 'account_id',
          lifecycle_state: 'disabled',
          runtime_route_status: 'disabled',
          retired: 1,
        },
        {
          index_kind: 'email_exact',
          lifecycle_state: 'disabled',
          runtime_route_status: 'disabled',
          retired: 1,
        },
      ]);
      // Retired at the deletion's stored time (its removal row's created_at), as the removal's
      // own write does, so every mirror and every retry write the same value.
      expect(
        lookup
          .prepare(
            `SELECT DISTINCT retired_at, disabled_at FROM lookup_identifiers
              WHERE tenant_id = 'tenant-a' AND account_id = 'account:user-d'`
          )
          .all()
      ).toEqual([{ retired_at: 33, disabled_at: 33 }]);
      expect(lookupRows('account:user-e')).toEqual([
        {
          index_kind: 'account_id',
          lifecycle_state: 'disabled',
          runtime_route_status: 'disabled',
          retired: 1,
        },
      ]);
      expect(lookupRows('account:user-n')).toEqual([]);
      expect(
        lookup
          .prepare(
            `SELECT COUNT(*) AS count FROM lookup_identifiers
              WHERE tenant_id = 'tenant-a' AND lifecycle_state = 'active'`
          )
          .get()
      ).toEqual({ count: 4 });
    });

    it('pages the source by (created_at, id) and resumes after the cursor', async () => {
      await seedDeleted();
      const state = {
        ...progress(),
        stage: 'retire_deleted' as const,
        afterCreatedAt: 20,
        afterId: 'account:user-d',
      };
      const done = { value: false };
      const { env } = controlEnv(state, done);
      await processTenantDisasterRecoveryLookupReprojection(env);
      expect(lookupRows('account:user-d')).toEqual([]);
      expect(lookupRows('account:user-e')).toEqual([
        {
          index_kind: 'account_id',
          lifecycle_state: 'disabled',
          runtime_route_status: 'disabled',
          retired: 1,
        },
      ]);
      expect(state).toMatchObject({
        stage: 'retire_deleted',
        afterCreatedAt: 22,
        afterId: 'account:user-n',
      });
    });

    it('refuses a removal publication of another account', async () => {
      await seedDeleted();
      const row = users
        .prepare(`SELECT payload_json FROM core_event_outbox WHERE id = 'outbox-d-removed'`)
        .get() as { payload_json: string };
      const payload = JSON.parse(row.payload_json) as { accountId: string };
      payload.accountId = 'account:user-a';
      users
        .prepare(`UPDATE core_event_outbox SET payload_json = ? WHERE id = 'outbox-d-removed'`)
        .run(JSON.stringify(payload));
      const state = { ...progress(), stage: 'retire_deleted' as const };
      const { env } = controlEnv(state, { value: false });
      await expect(processTenantDisasterRecoveryLookupReprojection(env)).rejects.toThrow(
        'tenant_dr_lookup_removal_publication_invalid'
      );
    });
  });
});
