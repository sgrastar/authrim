import { resolve } from 'node:path';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { DatabaseSync, type StatementSync } from './test-sqlite';
import { fileURLToPath } from 'node:url';
import type { D1Database, D1DatabaseSession } from '@cloudflare/workers-types';
import {
  buildLookupShardRegistryGenerationKey,
  buildLookupShardRegistrySnapshotKey,
  createLookupBlindIndex,
  ensureDatabaseAdapter,
  signLookupShardRegistry,
  type AccountDirectoryPublication,
  type AccountDirectoryRemovalPublication,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { exportJWK, generateKeyPair, type JWK } from 'jose';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createRoutingOutboxProcessor,
  processAccountLifecycleEventForOperation,
} from '../directory-scheduled';
import { AccountCreationOperationRepository } from '../account-creation-operation';
import { withLostResponse } from './helpers/lost-response-d1';

type SqlValue = string | number | null | Uint8Array;
const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const NOW = Math.floor(Date.now() / 1000);
const HMAC_KEY = { generation: 1, secret: '0123456789abcdef0123456789abcdef' };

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

  async all<T>() {
    return { success: true, results: this.statement.all(...this.values) as T[], meta: {} };
  }

  async run() {
    const result = this.statement.run(...this.values);
    return { success: true, results: [], meta: { changes: Number(result.changes) } };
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
  constructor(readonly database: DatabaseSync) {}

  private prepare(sql: string): UnboundStatement {
    return new UnboundStatement(sql, this.database);
  }

  readonly binding = {
    prepare: (sql: string) => this.prepare(sql),
    batch: async (statements: unknown[]) => this.batch(statements),
    exec: async (sql: string) => {
      this.database.exec(sql);
      return { count: 0, duration: 0 };
    },
    dump: async () => new ArrayBuffer(0),
    withSession: (_constraint: string) => this.session(),
  } as unknown as D1Database;

  private session(): D1DatabaseSession {
    return {
      prepare: (sql: string) => this.prepare(sql),
      batch: async (statements: unknown[]) => this.batch(statements),
      getBookmark: () => 'test-bookmark',
    } as unknown as D1DatabaseSession;
  }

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

async function publication(userId = 'user-a'): Promise<AccountDirectoryPublication> {
  const accountId = `account:${userId}`;
  return {
    operationId: 'operation-account-a',
    tenantId: 'tenant-a',
    accountId,
    idempotencyKey: `account-create:${'a'.repeat(64)}`,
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
          requiredBindingRouteGeneration: 3,
        },
        {
          dataRole: 'tenant_pii',
          residencyPartition: 'default',
          shardId: 'pii-1',
          bindingRef: 'TDB_PII_1',
          requiredBindingRouteGeneration: 3,
        },
      ],
    },
    indexes: [
      await createLookupBlindIndex('account_id', accountId, HMAC_KEY),
      await createLookupBlindIndex('email_exact', 'person@example.com', HMAC_KEY),
    ],
  };
}

/**
 * The runner side of the tenant gate for external plugin code (a compare-and-swap on its
 * generation, as the runner does it): open unless the test says otherwise.
 */
function gateService(state = { allowed: true, generation: 1 }) {
  return {
    state,
    getTenantExternalGate: vi.fn(async (input: { tenantId: string }) => ({
      tenantId: input.tenantId,
      ...state,
    })),
    setTenantExternalGate: vi.fn(
      async (input: { tenantId: string; allowed: boolean; ifGeneration?: number }) => {
        if (input.allowed) {
          if (input.ifGeneration !== state.generation) {
            throw new Error('plugin_dynamic_external_gate_generation_conflict');
          }
          if (!state.allowed) {
            state.allowed = true;
            state.generation += 1;
          }
        } else {
          state.allowed = false;
          state.generation += 1;
        }
        return { tenantId: input.tenantId, ...state };
      }
    ),
  };
}

describe('directory routing outbox processor', () => {
  let tenantDatabase: DatabaseSync;
  let lookupDatabase: DatabaseSync;
  let tenant: SqliteD1;
  let lookup: SqliteD1;
  let value: AccountDirectoryPublication;
  let privateJwk: JWK;
  let publicJwk: JWK;
  let registry: Map<string, string>;
  let adoptCoreLifecycleRpc: ReturnType<typeof vi.fn>;

  beforeAll(async () => {
    const pair = await generateKeyPair('EdDSA', { extractable: true });
    privateJwk = { ...(await exportJWK(pair.privateKey)), kid: 'lookup-test-key', alg: 'EdDSA' };
    publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'lookup-test-key', alg: 'EdDSA' };
  });

  beforeEach(async () => {
    tenantDatabase = new DatabaseSync(':memory:');
    lookupDatabase = new DatabaseSync(':memory:');
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/core/d1'))) {
      tenantDatabase.exec(sql);
    }
    tenantDatabase.exec('PRAGMA foreign_keys = ON');
    tenantDatabase.exec(
      `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, created_at, updated_at)
       VALUES ('subject:user-a', 'tenant-a', 'person', 'active', ${NOW}, ${NOW});
       INSERT INTO identity_accounts (
         id, tenant_id, user_id, account_type, lifecycle_state,
         primary_subject_id, created_at, updated_at
       ) VALUES (
         'account:user-a', 'tenant-a', 'user-a', 'end_user', 'active',
         'subject:user-a', ${NOW}, ${NOW}
       );`
    );
    for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, 'migrations/lookup/d1'))) {
      lookupDatabase.exec(sql);
    }
    lookupDatabase.exec('PRAGMA foreign_keys = ON');
    tenant = new SqliteD1(tenantDatabase);
    lookup = new SqliteD1(lookupDatabase);
    value = await publication();
    const token = await signLookupShardRegistry({
      registry: {
        environmentId: 'test',
        generation: 1,
        issuedAt: NOW - 60,
        expiresAt: NOW + 3600,
        ranges: [
          {
            startBucket: 0,
            endBucket: 4095,
            assignmentGeneration: 1,
            lookupShardId: 'lookup-1',
            bindingRef: 'LOOKUP_DB_1',
          },
        ],
      },
      privateJwk,
    });
    registry = new Map([
      [buildLookupShardRegistrySnapshotKey('test'), token],
      [buildLookupShardRegistryGenerationKey('test'), '1'],
    ]);
    // The authentication state adopts the published Core account (AccountLifecycleService).
    adoptCoreLifecycleRpc = vi.fn(async () => ({
      state: {
        lifecycle: 'active',
        revokedAfterMs: null,
        lastLoginAtMs: null,
        lifecycleVersionMs: 1,
        lifecycleOperationId: null,
      },
      endedSessions: [],
      changed: true,
    }));
  });

  afterEach(() => {
    tenantDatabase.close();
    lookupDatabase.close();
  });

  function insertOutbox(
    payload: unknown = value,
    options: { status?: string; attemptCount?: number; createdAt?: number } = {}
  ): void {
    const userId = value.accountId.slice('account:'.length);
    tenantDatabase
      .prepare(
        `INSERT INTO identity_onboarding_operations (
           operation_id, operation_kind, tenant_id, actor_id, idempotency_key,
           allocation_idempotency_key, request_hash, user_id, account_id,
           status, publication_json, created_at, updated_at
         ) VALUES (?, 'account_creation', 'tenant-a', 'admin-a', 'source-request-a', ?, ?, ?,
                   ?, 'writing', ?, ?, ?)`
      )
      .run(
        value.operationId,
        value.idempotencyKey,
        'b'.repeat(64),
        userId,
        value.accountId,
        JSON.stringify(value),
        options.createdAt ?? NOW,
        NOW
      );
    tenantDatabase
      .prepare(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES (?, 'tenant-a', 'account_routing', 'account.routing', 'account_created',
                   'account', ?, 1, 1, 1, ?, ?, ?, ?, ?)`
      )
      .run(
        'account-routing:operation-account-a',
        value.accountId,
        JSON.stringify(payload),
        options.status ?? 'pending',
        options.attemptCount ?? 0,
        options.createdAt ?? NOW,
        NOW
      );
  }

  function insertIdentifierReservation(): void {
    const email = value.indexes.find((index) => index.indexKind === 'email_exact');
    if (!email) throw new Error('missing_test_email_index');
    lookupDatabase
      .prepare(
        `INSERT INTO lookup_identifier_claims (
           claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
           hmac_key_generation, identifier_blind_digest, claim_id, account_id,
           claim_state, operation_id, lease_expires_at, created_at, updated_at
         ) VALUES ('reservation', ?, 'tenant-a', 'email_exact', ?, ?, ?, '', 'account:user-a',
                   'reserved', 'operation-account-a', ?, ?, ?)`
      )
      .run(
        email.virtualBucket,
        email.normalizationVersion,
        email.hmacKeyGeneration,
        email.digest,
        NOW + 7200,
        NOW,
        NOW
      );
  }

  function env(options: { includeLookup?: boolean } = {}): Env {
    return {
      AUTHRIM_ENVIRONMENT_NAME: 'test',
      // The tenant allows external plugin code (plugin.enabled), which hook targets require.
      PLUGIN_ENABLED: 'true',
      CONTROL: {
        listAccountDirectorySourceShards: vi.fn(async () => [
          {
            shardId: 'users-1',
            bindingRef: 'TDB_USERS_1',
            residencyPartition: 'default',
            routeGeneration: 3,
          },
        ]),
      },
      TENANT_RUNTIME_REGISTRY: { get: async (key: string) => registry.get(key) ?? null },
      TENANT_RUNTIME_REGISTRY_VERIFYING_PUBLIC_JWKS: JSON.stringify({ keys: [publicJwk] }),
      SESSION_REVOCATION_STORE: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({ adoptCoreLifecycleRpc })),
      },
      TDB_USERS_1: tenant.binding,
      ...(options.includeLookup === false ? {} : { LOOKUP_DB_1: lookup.binding }),
    } as unknown as Env;
  }

  function operationRepository(): AccountCreationOperationRepository {
    return new AccountCreationOperationRepository(
      ensureDatabaseAdapter(tenant.binding, 'directory-routing-operation-test')
    );
  }

  async function run(workerEnv: Env, cursor: Record<string, unknown> = {}) {
    return createRoutingOutboxProcessor(workerEnv, {
      operationRepositoryForTenant: async () => operationRepository(),
    })({
      adapter: {} as DatabaseAdapter,
      jobClass: 'routing_outbox',
      cursor,
      rowLimit: 100,
      deadlineMs: (NOW + 10) * 1000,
      ownerId: 'directory-owner',
      fencingToken: 1,
      nowMs: () => NOW * 1000,
    });
  }

  it('uses the account-scoped outbox index for active route revalidation', () => {
    const plan = tenantDatabase
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT account.id, outbox.payload_json
           FROM identity_accounts account
           JOIN core_event_outbox outbox
             ON outbox.tenant_id = account.tenant_id
            AND outbox.outbox_kind = 'account_routing'
            AND outbox.subject_id = account.id
            AND outbox.event_type = 'account_created'
            AND outbox.route_generation = 1
          WHERE account.tenant_id = ? AND account.id = ?
            AND outbox.status = 'succeeded'`
      )
      .all('tenant-a', 'account:user-a') as Array<{ detail: string }>;

    expect(plan.map((row) => row.detail).join('\n')).toContain('idx_core_event_outbox_subject');
  });

  it('updates the operation fixture through the D1 adapter boundary', async () => {
    insertOutbox();
    const operation = await operationRepository().findForPublication(value);
    expect(operation?.status).toBe('writing');

    await expect(
      operationRepository().recordDirectoryOutcome({
        publication: value,
        outcome: 'succeeded',
        now: NOW,
      })
    ).resolves.toMatchObject({ status: 'succeeded' });
  });

  it('snapshots plugin targets and expands a durable activation event idempotently', async () => {
    insertOutbox();
    await operationRepository().recordDirectoryOutcome({
      publication: value,
      outcome: 'succeeded',
      now: NOW,
    });
    const resolveAccountEventInstallations = vi.fn(async () => [
      { installationId: 'installation-a', capability: 'hook.account.lifecycle' as const },
    ]);
    const settings = new Map<string, string>();
    const workerEnv = env() as Env & Record<string, unknown>;
    workerEnv.PLUGIN_RUNNER = {
      ...gateService(),
      resolveAccountEventInstallations,
    } as unknown as Env['PLUGIN_RUNNER'];
    workerEnv.SETTINGS = {
      get: async (key: string) => settings.get(key) ?? null,
      put: async (key: string, value: string) => {
        settings.set(key, value);
      },
    } as unknown as Env['SETTINGS'];

    const processor = createRoutingOutboxProcessor(workerEnv, {
      operationRepositoryForTenant: async () => operationRepository(),
    });
    const invoke = () =>
      processor({
        adapter: {} as DatabaseAdapter,
        jobClass: 'routing_outbox',
        cursor: {},
        rowLimit: 1,
        deadlineMs: (NOW + 10) * 1000,
        ownerId: 'directory-owner',
        fencingToken: 1,
        nowMs: () => NOW * 1000,
      });

    await expect(invoke()).resolves.toMatchObject({
      cursor: { after_shard_id: null },
      processedRows: 1,
    });
    expect(resolveAccountEventInstallations).toHaveBeenCalledTimes(1);
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, json_extract(metadata_json, '$.plugin_targets') AS plugin_targets_json
             FROM core_event_outbox WHERE outbox_kind = 'account_lifecycle' LIMIT 1`
        )
        .get()
    ).toEqual({
      status: 'succeeded',
      plugin_targets_json: JSON.stringify([
        { installationId: 'installation-a', capability: 'hook.account.lifecycle' },
      ]),
    });
    expect(
      tenantDatabase
        .prepare(
          `SELECT tenant_id, plugin_installation_id, topic AS capability, event_type, status
             FROM core_event_outbox WHERE outbox_kind = 'plugin_hook'`
        )
        .all()
    ).toEqual([
      {
        tenant_id: 'tenant-a',
        plugin_installation_id: 'installation-a',
        capability: 'hook.account.lifecycle',
        event_type: 'account.created',
        status: 'queued',
      },
    ]);

    tenantDatabase
      .prepare(
        `UPDATE core_event_outbox
            SET status = 'succeeded', completed_at = ?, updated_at = ?
          WHERE id = 'account-routing:operation-account-a' AND outbox_kind = 'account_routing'`
      )
      .run(NOW, NOW);
    await expect(invoke()).resolves.toMatchObject({ processedRows: 0 });
    expect(resolveAccountEventInstallations).toHaveBeenCalledTimes(1);
    expect(
      tenantDatabase
        .prepare(
          `SELECT COUNT(*) AS count FROM core_event_outbox WHERE outbox_kind = 'plugin_hook'`
        )
        .get()
    ).toEqual({ count: 1 });
  });

  it('delivers the completed account lifecycle event immediately and idempotently', async () => {
    insertOutbox();
    await operationRepository().recordDirectoryOutcome({
      publication: value,
      outcome: 'succeeded',
      now: NOW,
    });
    const resolveAccountEventInstallations = vi.fn(async () => []);
    const settings = new Map<string, string>();
    const workerEnv = env() as Env & Record<string, unknown>;
    workerEnv.PLUGIN_RUNNER = {
      ...gateService(),
      resolveAccountEventInstallations,
    } as unknown as Env['PLUGIN_RUNNER'];
    workerEnv.SETTINGS = {
      get: async (key: string) => settings.get(key) ?? null,
      put: async (key: string, value: string) => {
        settings.set(key, value);
      },
    } as unknown as Env['SETTINGS'];

    await expect(
      processAccountLifecycleEventForOperation(workerEnv, tenant.binding, {
        tenantId: value.tenantId,
        operationId: value.operationId,
        now: NOW,
      })
    ).resolves.toBe(true);
    await expect(
      processAccountLifecycleEventForOperation(workerEnv, tenant.binding, {
        tenantId: value.tenantId,
        operationId: value.operationId,
        now: NOW,
      })
    ).resolves.toBe(false);
    expect(resolveAccountEventInstallations).toHaveBeenCalledTimes(1);
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, attempt_count FROM core_event_outbox
            WHERE outbox_kind = 'account_lifecycle' LIMIT 1`
        )
        .get()
    ).toEqual({ status: 'succeeded', attempt_count: 1 });
  });

  it('takes the account event targets from ACCOUNT_EVENT_TARGETS before the plugin runner', async () => {
    insertOutbox();
    await operationRepository().recordDirectoryOutcome({
      publication: value,
      outcome: 'succeeded',
      now: NOW,
    });
    const resolveAccountEventInstallations = vi.fn(async () => [
      { installationId: 'installation-runner', capability: 'hook.account.lifecycle' as const },
    ]);
    const resolveTargets = vi.fn(async () => [
      { installationId: 'installation-port', capability: 'hook.account.lifecycle' as const },
    ]);
    const settings = new Map<string, string>();
    const workerEnv = env() as Env & Record<string, unknown>;
    workerEnv.PLUGIN_RUNNER = {
      ...gateService(),
      resolveAccountEventInstallations,
    } as unknown as Env['PLUGIN_RUNNER'];
    workerEnv.ACCOUNT_EVENT_TARGETS = { resolve: resolveTargets };
    workerEnv.SETTINGS = {
      get: async (key: string) => settings.get(key) ?? null,
      put: async (key: string, value: string) => {
        settings.set(key, value);
      },
    } as unknown as Env['SETTINGS'];

    await expect(
      processAccountLifecycleEventForOperation(workerEnv, tenant.binding, {
        tenantId: value.tenantId,
        operationId: value.operationId,
        now: NOW,
      })
    ).resolves.toBe(true);
    expect(resolveTargets).toHaveBeenCalledTimes(1);
    expect(resolveTargets).toHaveBeenCalledWith('tenant-a');
    expect(resolveAccountEventInstallations).not.toHaveBeenCalled();
    expect(
      tenantDatabase
        .prepare(
          `SELECT plugin_installation_id FROM core_event_outbox WHERE outbox_kind = 'plugin_hook'`
        )
        .all()
    ).toEqual([{ plugin_installation_id: 'installation-port' }]);
  });

  it.each([
    ['a transient error', () => new Error('D1_ERROR: Network connection lost')],
    [
      'a UNIQUE constraint error',
      () => new Error('D1_ERROR: UNIQUE constraint failed: core_event_outbox.id'),
    ],
  ] as const)(
    'surfaces %s from a lost lifecycle event claim as it is, after one commit',
    async (_name, make) => {
      insertOutbox();
      await operationRepository().recordDirectoryOutcome({
        publication: value,
        outcome: 'succeeded',
        now: NOW,
      });
      const failure = make();
      const losing = withLostResponse(
        tenant.binding,
        "SET status = 'leased', attempt_count = attempt_count + 1",
        failure
      );
      await expect(
        processAccountLifecycleEventForOperation(env(), losing.binding, {
          tenantId: value.tenantId,
          operationId: value.operationId,
          now: NOW,
        })
      ).rejects.toBe(failure);
      expect(losing.commits()).toBe(1);
      expect(
        tenantDatabase
          .prepare(
            `SELECT status, attempt_count FROM core_event_outbox
              WHERE outbox_kind = 'account_lifecycle' LIMIT 1`
          )
          .get()
      ).toEqual({ status: 'leased', attempt_count: 1 });
    }
  );

  it('surfaces a lost routing claim response as it is, after one commit', async () => {
    insertOutbox();
    const failure = new Error('D1_ERROR: Network connection lost');
    const losing = withLostResponse(
      tenant.binding,
      "WHERE id = ? AND outbox_kind = 'account_routing' AND (",
      failure
    );
    const workerEnv = env() as Env & Record<string, unknown>;
    workerEnv.TDB_USERS_1 = losing.binding;
    await expect(run(workerEnv)).rejects.toBe(failure);
    expect(losing.commits()).toBe(1);
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, attempt_count FROM core_event_outbox
            WHERE outbox_kind = 'account_routing' LIMIT 1`
        )
        .get()
    ).toEqual({ status: 'leased', attempt_count: 1 });
  });

  describe('external plugin code is allowed per tenant (plugin.enabled)', () => {
    const installation = [
      { installationId: 'installation-a', capability: 'hook.account.lifecycle' as const },
    ];

    async function arrangeEvent(
      settings: Record<string, string>,
      envOverrides: Record<string, unknown>,
      gate = gateService()
    ) {
      insertOutbox();
      await operationRepository().recordDirectoryOutcome({
        publication: value,
        outcome: 'succeeded',
        now: NOW,
      });
      const resolveAccountEventInstallations = vi.fn(async () => installation);
      const store = new Map<string, string>(Object.entries(settings));
      const unreadable = { value: false };
      const workerEnv = env() as Env & Record<string, unknown>;
      Object.assign(workerEnv, envOverrides);
      workerEnv.PLUGIN_RUNNER = {
        ...gate,
        resolveAccountEventInstallations,
      } as unknown as Env['PLUGIN_RUNNER'];
      workerEnv.SETTINGS = {
        get: async (key: string) => {
          if (unreadable.value && key.endsWith(':plugin')) throw new Error('kv_unavailable');
          return store.get(key) ?? null;
        },
        put: async (key: string, value: string) => {
          store.set(key, value);
        },
      } as unknown as Env['SETTINGS'];
      const processAt = (now: number) =>
        processAccountLifecycleEventForOperation(workerEnv, tenant.binding, {
          tenantId: value.tenantId,
          operationId: value.operationId,
          now,
        });
      const snapshot = () => ({
        resolveAccountEventInstallations,
        event: tenantDatabase
          .prepare(
            `SELECT status, json_extract(metadata_json, '$.plugin_targets') AS plugin_targets_json
               FROM core_event_outbox WHERE outbox_kind = 'account_lifecycle' LIMIT 1`
          )
          .get(),
        queued: tenantDatabase
          .prepare(
            `SELECT COUNT(*) AS count FROM core_event_outbox WHERE outbox_kind = 'plugin_hook'`
          )
          .get(),
      });
      return { processAt, snapshot, unreadable, gate };
    }

    async function completeEvent(
      settings: Record<string, string>,
      envOverrides: Record<string, unknown>
    ) {
      const { processAt, snapshot } = await arrangeEvent(settings, envOverrides);
      await expect(processAt(NOW)).resolves.toBe(true);
      return snapshot();
    }

    const pluginDoc = (enabled: boolean) => ({
      'settings:tenant:tenant-a:plugin': JSON.stringify({ 'plugin.enabled': enabled }),
    });

    it.each([
      ['by default (nothing set)', {}, { PLUGIN_ENABLED: undefined }],
      ['by the environment variable', {}, { PLUGIN_ENABLED: 'false' }],
      ['by the tenant value, over an environment variable that is on', pluginDoc(false), {}],
    ])('queues no hook and resolves no target when it is off %s', async (_, settings, envs) => {
      const { resolveAccountEventInstallations, event, queued } = await completeEvent(
        settings,
        envs
      );

      expect(resolveAccountEventInstallations).not.toHaveBeenCalled();
      expect(event).toEqual({ status: 'succeeded', plugin_targets_json: '[]' });
      expect(queued).toEqual({ count: 0 });
    });

    it('queues the hook when the tenant turned it on, over an environment variable that is off', async () => {
      const { resolveAccountEventInstallations, event, queued } = await completeEvent(
        pluginDoc(true),
        { PLUGIN_ENABLED: 'false' }
      );

      expect(resolveAccountEventInstallations).toHaveBeenCalledTimes(1);
      expect(event).toEqual({
        status: 'succeeded',
        plugin_targets_json: JSON.stringify(installation),
      });
      expect(queued).toEqual({ count: 1 });
    });

    it('holds the event back, queuing nothing, while the setting cannot be read, and decides once it can be', async () => {
      const { processAt, snapshot, unreadable } = await arrangeEvent(pluginDoc(true), {});
      unreadable.value = true;

      await expect(processAt(NOW)).resolves.toBe(false);

      // Not a decision: no snapshot is stored, no hook is queued, nothing was resolved, and the
      // event is retried (it did not succeed).
      const held = snapshot();
      expect(held.resolveAccountEventInstallations).not.toHaveBeenCalled();
      expect(held.event).toEqual({ status: 'retry', plugin_targets_json: null });
      expect(held.queued).toEqual({ count: 0 });

      unreadable.value = false;
      await expect(processAt(NOW + 24 * 3600)).resolves.toBe(true);
      const decided = snapshot();
      expect(decided.resolveAccountEventInstallations).toHaveBeenCalledTimes(1);
      expect(decided.event).toEqual({
        status: 'succeeded',
        plugin_targets_json: JSON.stringify(installation),
      });
      expect(decided.queued).toEqual({ count: 1 });
    });

    it('initializes a closed gate of an allowed tenant, then resolves the targets', async () => {
      // The gate has no row yet (just migrated, restored, or a save whose gate write is pending),
      // while the setting allows external plugins: "not initialized" is not "off".
      const gate = gateService({ allowed: false, generation: 0 });
      const { processAt, snapshot } = await arrangeEvent(pluginDoc(true), {}, gate);

      await expect(processAt(NOW)).resolves.toBe(true);

      expect(gate.setTenantExternalGate).toHaveBeenCalledWith({
        tenantId: 'tenant-a',
        allowed: true,
        ifGeneration: 0,
      });
      expect(gate.state).toMatchObject({ allowed: true });
      const done = snapshot();
      expect(done.resolveAccountEventInstallations).toHaveBeenCalledTimes(1);
      expect(done.event).toEqual({
        status: 'succeeded',
        plugin_targets_json: JSON.stringify(installation),
      });
      expect(done.queued).toEqual({ count: 1 });
    });

    it('does not write the gate of an allowed tenant whose gate is open already', async () => {
      const gate = gateService({ allowed: true, generation: 3 });
      const { processAt } = await arrangeEvent(pluginDoc(true), {}, gate);

      await expect(processAt(NOW)).resolves.toBe(true);
      expect(gate.setTenantExternalGate).not.toHaveBeenCalled();
    });

    it.each([
      [
        'the gate cannot be opened',
        { setTenantExternalGate: vi.fn().mockRejectedValue(new Error('boom')) },
      ],
      [
        'the open is refused as stale every time',
        {
          setTenantExternalGate: vi
            .fn()
            .mockRejectedValue(new Error('plugin_dynamic_external_gate_generation_conflict')),
        },
      ],
      [
        'the gate cannot be read',
        { getTenantExternalGate: vi.fn().mockRejectedValue(new Error('boom')) },
      ],
    ])('retries the event, storing nothing, when %s', async (_, broken) => {
      const gate = { ...gateService({ allowed: false, generation: 0 }), ...broken };
      const { processAt, snapshot } = await arrangeEvent(pluginDoc(true), {}, gate);

      await expect(processAt(NOW)).resolves.toBe(false);

      const held = snapshot();
      expect(held.resolveAccountEventInstallations).not.toHaveBeenCalled();
      expect(held.event).toEqual({ status: 'retry', plugin_targets_json: null });
      expect(held.queued).toEqual({ count: 0 });
    });

    it('stores [] for a tenant that turned it off even though its gate is closed and writable', async () => {
      const gate = gateService({ allowed: false, generation: 0 });
      const { processAt, snapshot } = await arrangeEvent(pluginDoc(false), {}, gate);

      await expect(processAt(NOW)).resolves.toBe(true);

      expect(snapshot().event).toEqual({ status: 'succeeded', plugin_targets_json: '[]' });
      expect(gate.setTenantExternalGate).not.toHaveBeenCalled();
    });

    it('stores the empty list for good only when the setting was read and is off', async () => {
      const { processAt, snapshot } = await arrangeEvent(pluginDoc(false), {});

      await expect(processAt(NOW)).resolves.toBe(true);

      expect(snapshot().event).toEqual({ status: 'succeeded', plugin_targets_json: '[]' });
    });
  });

  it('does not let lifecycle event backlog consume the entire routing shard visit', async () => {
    insertOutbox();
    insertIdentifierReservation();
    await operationRepository().recordDirectoryOutcome({
      publication: value,
      outcome: 'succeeded',
      now: NOW,
    });
    tenantDatabase.exec(
      `INSERT INTO identity_subjects (
         id, tenant_id, subject_type, lifecycle_state, created_at, updated_at
       ) VALUES ('subject:user-b', 'tenant-a', 'person', 'active', ${NOW}, ${NOW});
       INSERT INTO identity_accounts (
         id, tenant_id, user_id, account_type, lifecycle_state,
         primary_subject_id, created_at, updated_at
       ) VALUES (
         'account:user-b', 'tenant-a', 'user-b', 'end_user', 'active',
         'subject:user-b', ${NOW - 1}, ${NOW}
       );
       INSERT INTO identity_onboarding_operations (
         operation_id, operation_kind, tenant_id, actor_id, idempotency_key,
         allocation_idempotency_key, request_hash, user_id, account_id,
         status, publication_json, created_at, completed_at, updated_at
       ) VALUES (
         'operation-account-b', 'account_creation', 'tenant-a', 'admin-b', 'source-request-b',
         'account-create:${'c'.repeat(64)}', '${'d'.repeat(64)}', 'user-b', 'account:user-b',
         'succeeded', NULL, ${NOW - 1}, ${NOW - 1}, ${NOW - 1}
       );
       INSERT INTO core_event_outbox (
         id, tenant_id, outbox_kind, topic, event_type, event_version,
         subject_type, subject_id, operation_id, payload_json, status,
         attempt_count, created_at, updated_at
       ) VALUES (
         'account-event:user-b', 'tenant-a', 'account_lifecycle', 'account.lifecycle',
         'account.created', 1, 'account', 'account:user-b', 'operation-account-b',
         '{"tenantId":"tenant-a","accountId":"account:user-b","userId":"user-b","eventType":"account.created","eventVersion":1}',
         'pending', 0, ${NOW - 1}, ${NOW - 1}
       );`
    );
    let nowMs = NOW * 1000;
    const workerEnv = env() as Env & Record<string, unknown>;
    workerEnv.PLUGIN_RUNNER = {
      ...gateService(),
      resolveAccountEventInstallations: vi.fn(async () => {
        nowMs += 1600;
        return [];
      }),
    } as unknown as Env['PLUGIN_RUNNER'];
    const settings = new Map<string, string>();
    workerEnv.SETTINGS = {
      get: async (key: string) => settings.get(key) ?? null,
      put: async (key: string, value: string) => {
        settings.set(key, value);
      },
    } as unknown as Env['SETTINGS'];

    const result = await createRoutingOutboxProcessor(workerEnv, {
      operationRepositoryForTenant: async () => operationRepository(),
    })({
      adapter: {} as DatabaseAdapter,
      jobClass: 'routing_outbox',
      cursor: {},
      rowLimit: 100,
      deadlineMs: NOW * 1000 + 3000,
      ownerId: 'directory-owner',
      fencingToken: 1,
      nowMs: () => nowMs,
    });

    expect(result.processedRows).toBe(2);
    expect(result.cursor).toEqual({ after_shard_id: 'users-1' });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status FROM core_event_outbox
            WHERE id = 'account-routing:operation-account-a' AND outbox_kind = 'account_routing'`
        )
        .get()
    ).toEqual({ status: 'succeeded' });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, COUNT(*) AS count FROM core_event_outbox
            WHERE outbox_kind = 'account_lifecycle' GROUP BY status`
        )
        .all()
    ).toEqual([
      { status: 'pending', count: 1 },
      { status: 'succeeded', count: 1 },
    ]);
  });

  it.each([
    { lifecycleBatchSize: undefined, succeeded: 2 },
    { lifecycleBatchSize: 1, succeeded: 1 },
  ])(
    'checks the deadline between lifecycle event batches of $lifecycleBatchSize',
    async ({ lifecycleBatchSize, succeeded }) => {
      insertOutbox();
      insertIdentifierReservation();
      await operationRepository().recordDirectoryOutcome({
        publication: value,
        outcome: 'succeeded',
        now: NOW,
      });
      tenantDatabase.exec(
        `INSERT INTO identity_subjects (
           id, tenant_id, subject_type, lifecycle_state, created_at, updated_at
         ) VALUES ('subject:user-b', 'tenant-a', 'person', 'active', ${NOW}, ${NOW});
         INSERT INTO identity_accounts (
           id, tenant_id, user_id, account_type, lifecycle_state,
           primary_subject_id, created_at, updated_at
         ) VALUES (
           'account:user-b', 'tenant-a', 'user-b', 'end_user', 'active',
           'subject:user-b', ${NOW - 1}, ${NOW}
         );
         INSERT INTO identity_onboarding_operations (
           operation_id, operation_kind, tenant_id, actor_id, idempotency_key,
           allocation_idempotency_key, request_hash, user_id, account_id,
           status, publication_json, created_at, completed_at, updated_at
         ) VALUES (
           'operation-account-b', 'account_creation', 'tenant-a', 'admin-b', 'source-request-b',
           'account-create:${'c'.repeat(64)}', '${'d'.repeat(64)}', 'user-b', 'account:user-b',
           'succeeded', NULL, ${NOW - 1}, ${NOW - 1}, ${NOW - 1}
         );
         INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, event_version,
           subject_type, subject_id, operation_id, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES (
           'account-event:user-b', 'tenant-a', 'account_lifecycle', 'account.lifecycle',
           'account.created', 1, 'account', 'account:user-b', 'operation-account-b',
           '{"tenantId":"tenant-a","accountId":"account:user-b","userId":"user-b","eventType":"account.created","eventVersion":1}',
           'pending', 0, ${NOW - 1}, ${NOW - 1}
         );`
      );
      let nowMs = NOW * 1000;
      const workerEnv = env() as Env & Record<string, unknown>;
      workerEnv.PLUGIN_RUNNER = {
        ...gateService(),
        resolveAccountEventInstallations: vi.fn(async () => {
          nowMs += 1600;
          return [];
        }),
      } as unknown as Env['PLUGIN_RUNNER'];
      const settings = new Map<string, string>();
      workerEnv.SETTINGS = {
        get: async (key: string) => settings.get(key) ?? null,
        put: async (key: string, value: string) => {
          settings.set(key, value);
        },
      } as unknown as Env['SETTINGS'];

      // No routing work waits: the lifecycle events are the whole visit.
      tenantDatabase.exec(
        `UPDATE core_event_outbox SET status = 'succeeded' WHERE outbox_kind = 'account_routing'`
      );
      await createRoutingOutboxProcessor(workerEnv, {
        operationRepositoryForTenant: async () => operationRepository(),
      })({
        adapter: {} as DatabaseAdapter,
        jobClass: 'routing_outbox',
        cursor: {},
        rowLimit: 100,
        // The first event's target lookup takes the clock past it.
        deadlineMs: NOW * 1000 + 1000,
        ownerId: 'directory-owner',
        fencingToken: 1,
        nowMs: () => nowMs,
        ...(lifecycleBatchSize === undefined ? {} : { lifecycleBatchSize }),
      });
      expect(
        tenantDatabase
          .prepare(
            `SELECT COUNT(*) AS count FROM core_event_outbox
              WHERE outbox_kind = 'account_lifecycle' AND status = 'succeeded'`
          )
          .get()
      ).toEqual({ count: succeeded });
    }
  );

  it('processes a lifecycle event for a canonical symbol-prefixed NanoID', async () => {
    const userId = `-${'a'.repeat(20)}`;
    value = await publication(userId);
    tenantDatabase
      .prepare(
        `INSERT INTO identity_subjects (
           id, tenant_id, subject_type, lifecycle_state, created_at, updated_at
         ) VALUES (?, ?, 'person', 'active', ?, ?)`
      )
      .run(`subject:${userId}`, value.tenantId, NOW, NOW);
    tenantDatabase
      .prepare(
        `INSERT INTO identity_accounts (
           id, tenant_id, user_id, account_type, lifecycle_state,
           primary_subject_id, created_at, updated_at
         ) VALUES (?, ?, ?, 'end_user', 'active', ?, ?, ?)`
      )
      .run(value.accountId, value.tenantId, userId, `subject:${userId}`, NOW, NOW);
    insertOutbox();
    tenantDatabase
      .prepare(
        `UPDATE core_event_outbox
            SET status = 'succeeded', completed_at = ?, updated_at = ?
          WHERE id = 'account-routing:operation-account-a' AND outbox_kind = 'account_routing'`
      )
      .run(NOW, NOW);
    await operationRepository().recordDirectoryOutcome({
      publication: value,
      outcome: 'succeeded',
      now: NOW,
    });
    const workerEnv = env() as Env & Record<string, unknown>;
    workerEnv.PLUGIN_RUNNER = {
      ...gateService(),
      resolveAccountEventInstallations: vi.fn(async () => []),
    } as unknown as Env['PLUGIN_RUNNER'];
    const settings = new Map<string, string>();
    workerEnv.SETTINGS = {
      get: async (key: string) => settings.get(key) ?? null,
      put: async (key: string, value: string) => {
        settings.set(key, value);
      },
    } as unknown as Env['SETTINGS'];

    await expect(run(workerEnv)).resolves.toMatchObject({ processedRows: 1 });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, payload_json FROM core_event_outbox
            WHERE outbox_kind = 'account_lifecycle' LIMIT 1`
        )
        .get()
    ).toEqual({
      status: 'succeeded',
      payload_json: JSON.stringify({
        tenantId: value.tenantId,
        accountId: value.accountId,
        userId,
        eventType: 'account.created',
        eventVersion: 1,
      }),
    });
  });

  it('claims and publishes a due row, activating the account last', async () => {
    insertOutbox();
    insertIdentifierReservation();

    await expect(run(env())).resolves.toEqual({
      cursor: { after_shard_id: 'users-1' },
      processedRows: 1,
    });
    expect(
      tenantDatabase
        .prepare(
          `SELECT directory_publication_state FROM identity_accounts WHERE id = 'account:user-a'`
        )
        .get()
    ).toEqual({ directory_publication_state: 'active' });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, last_error_code FROM identity_onboarding_operations
            WHERE operation_kind = 'account_creation'`
        )
        .get()
    ).toEqual({ status: 'succeeded', last_error_code: null });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, attempt_count, lease_owner FROM core_event_outbox
            WHERE outbox_kind = 'account_routing'`
        )
        .get()
    ).toEqual({ status: 'succeeded', attempt_count: 1, lease_owner: null });
    expect(adoptCoreLifecycleRpc).toHaveBeenCalledWith(
      'tenant-a',
      'user-a',
      'account:user-a',
      'active',
      expect.any(Number),
      null,
      expect.any(Number)
    );
  });

  it('claims identifier_added without requiring a second account-creation operation', async () => {
    insertOutbox();
    insertIdentifierReservation();
    await run(env());

    const accountIndex = value.indexes.find((index) => index.indexKind === 'account_id');
    if (!accountIndex) throw new Error('missing_test_account_index');
    const credentialIndex = await createLookupBlindIndex(
      'external_subject',
      { issuer: 'urn:authrim:passkey:example.com', subject: 'credential-a' },
      HMAC_KEY
    );
    const addition: AccountDirectoryPublication = {
      ...value,
      operationId: 'passkey-route-passkey-a',
      idempotencyKey: `auth-passkey-route:${'c'.repeat(64)}`,
      indexes: [accountIndex, credentialIndex],
    };
    lookupDatabase
      .prepare(
        `INSERT INTO lookup_identifier_claims (
           claim_kind, virtual_bucket, tenant_id, index_kind, normalization_version,
           hmac_key_generation, identifier_blind_digest, claim_id, account_id,
           claim_state, operation_id, lease_expires_at, created_at, updated_at
         ) VALUES ('reservation', ?, 'tenant-a', 'external_subject', ?, ?, ?, '', 'account:user-a',
                   'reserved', ?, ?, ?, ?)`
      )
      .run(
        credentialIndex.virtualBucket,
        credentialIndex.normalizationVersion,
        credentialIndex.hmacKeyGeneration,
        credentialIndex.digest,
        addition.operationId,
        NOW + 7200,
        NOW,
        NOW
      );
    tenantDatabase
      .prepare(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES (?, 'tenant-a', 'account_routing', 'account.routing', 'identifier_added',
                   'account', 'account:user-a', 1, 1, 1, ?, 'pending', 0, ?, ?)`
      )
      .run('account-routing:passkey-route-passkey-a', JSON.stringify(addition), NOW + 1, NOW + 1);

    await expect(run(env())).resolves.toMatchObject({ processedRows: 2 });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status FROM core_event_outbox
            WHERE id = 'account-routing:passkey-route-passkey-a' AND outbox_kind = 'account_routing'`
        )
        .get()
    ).toEqual({ status: 'succeeded' });
    expect(
      lookupDatabase
        .prepare(
          `SELECT lifecycle_state FROM lookup_identifiers
            WHERE index_kind = 'external_subject' AND identifier_blind_digest = ?`
        )
        .get(credentialIndex.digest)
    ).toEqual({ lifecycle_state: 'active' });
  });

  it('stores only a fixed retry code and backoff for transient failures', async () => {
    insertOutbox();

    await expect(run(env({ includeLookup: false }))).resolves.toMatchObject({ processedRows: 1 });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, last_error_code, next_attempt_at > ${NOW} AS has_backoff,
                  lease_owner FROM core_event_outbox WHERE outbox_kind = 'account_routing'`
        )
        .get()
    ).toEqual({
      status: 'retry',
      last_error_code: 'directory_routing_retryable',
      has_backoff: 1,
      lease_owner: null,
    });
  });

  it('blocks a failed row after the two-hour retry budget', async () => {
    insertOutbox(value, { createdAt: NOW - 7200 });

    await expect(run(env({ includeLookup: false }))).resolves.toMatchObject({ processedRows: 1 });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, last_error_code, next_attempt_at FROM core_event_outbox
            WHERE outbox_kind = 'account_routing'`
        )
        .get()
    ).toEqual({
      status: 'blocked',
      last_error_code: 'directory_routing_retry_budget_exhausted',
      next_attempt_at: null,
    });
    expect(
      lookupDatabase.prepare(`SELECT COUNT(*) AS count FROM lookup_identifiers`).get()
    ).toEqual({ count: 0 });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, last_error_code FROM identity_onboarding_operations
            WHERE operation_kind = 'account_creation'`
        )
        .get()
    ).toEqual({
      status: 'blocked',
      last_error_code: 'directory_routing_retry_budget_exhausted',
    });
  });

  /**
   * A removal of the published account, accepted `ageSeconds` ago: an account deletion's row
   * (`account-routing-removal:account-delete:…`) or an identifier unlink's.
   */
  async function insertRemoval(kind: 'account' | 'identifier', ageSeconds: number) {
    const operationId =
      kind === 'account' ? `account-delete:${'d'.repeat(64)}` : 'identifier-remove-a';
    const removal: AccountDirectoryRemovalPublication = {
      operationId,
      tenantId: value.tenantId,
      accountId: value.accountId,
      idempotencyKey: operationId,
      routeProjection: value.routeProjection,
      scope: kind,
      indexes:
        kind === 'account'
          ? value.indexes
          : value.indexes.filter((index) => index.indexKind === 'email_exact'),
    };
    if (kind === 'account')
      tenantDatabase.exec(
        `UPDATE identity_accounts SET lifecycle_state = 'deleting', directory_publication_state = 'disabled'
          WHERE id = 'account:user-a'`
      );
    const id = `account-routing-removal:${operationId}`;
    tenantDatabase
      .prepare(
        `INSERT INTO core_event_outbox (
           id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
           route_generation, route_schema_version, hmac_key_generation, payload_json, status,
           attempt_count, created_at, updated_at
         ) VALUES (?, 'tenant-a', 'account_routing', 'account.routing', ?, 'account', ?, 1, 1, 1,
                   ?, 'pending', 0, ?, ?)`
      )
      .run(
        id,
        kind === 'account' ? 'account_deleted' : 'identifier_removed',
        value.accountId,
        JSON.stringify(removal),
        NOW - ageSeconds,
        NOW - ageSeconds
      );
    return id;
  }

  const outboxRow = (id: string) =>
    tenantDatabase
      .prepare(`SELECT status, last_error_code FROM core_event_outbox WHERE id = ?`)
      .get(id);

  /** The published account: its routing row succeeded and its Lookup rows active. */
  async function published() {
    insertOutbox();
    insertIdentifierReservation();
    await expect(run(env())).resolves.toMatchObject({ processedRows: 1 });
  }

  it('removes an account deletion accepted three hours ago instead of blocking it (no age budget)', async () => {
    await published();
    const id = await insertRemoval('account', 3 * 60 * 60);

    await run(env());
    expect(outboxRow(id)).toEqual({ status: 'succeeded', last_error_code: null });
    expect(
      lookupDatabase
        .prepare(`SELECT DISTINCT lifecycle_state, runtime_route_status FROM lookup_identifiers`)
        .all()
    ).toEqual([{ lifecycle_state: 'disabled', runtime_route_status: 'disabled' }]);
  });

  it('retries a failed account deletion removal past the age budget, never blocking it', async () => {
    await published();
    const id = await insertRemoval('account', 3 * 60 * 60);

    await run(env({ includeLookup: false }));
    expect(outboxRow(id)).toEqual({
      status: 'retry',
      last_error_code: 'directory_routing_retryable',
    });
  });

  it('still blocks an identifier removal past the age budget (only account deletions are exempt)', async () => {
    await published();
    const id = await insertRemoval('identifier', 3 * 60 * 60);

    await run(env());
    expect(outboxRow(id)).toEqual({
      status: 'blocked',
      last_error_code: 'directory_routing_retry_budget_exhausted',
    });
    expect(
      lookupDatabase
        .prepare(
          `SELECT COUNT(*) AS count FROM lookup_identifiers WHERE lifecycle_state = 'active'`
        )
        .get()
    ).toEqual({ count: 2 });
  });

  it('blocks a payload containing an unexpected raw email without touching Lookup', async () => {
    insertOutbox({ ...value, rawEmail: 'person@example.com' });

    await expect(run(env())).resolves.toMatchObject({ processedRows: 1 });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, last_error_code FROM core_event_outbox
            WHERE outbox_kind = 'account_routing'`
        )
        .get()
    ).toEqual({ status: 'blocked', last_error_code: 'directory_routing_invalid' });
    expect(
      lookupDatabase.prepare(`SELECT COUNT(*) AS count FROM lookup_identifiers`).get()
    ).toEqual({ count: 0 });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, last_error_code FROM identity_onboarding_operations
            WHERE operation_kind = 'account_creation'`
        )
        .get()
    ).toEqual({ status: 'blocked', last_error_code: 'directory_routing_invalid' });
  });

  it('takes over an expired lease using the incremented attempt as its fencing token', async () => {
    insertOutbox(value, { status: 'leased', attemptCount: 4 });
    insertIdentifierReservation();
    tenantDatabase.exec(
      `UPDATE core_event_outbox
          SET lease_owner = 'expired-owner', lease_expires_at = ${NOW - 1}
        WHERE outbox_kind = 'account_routing'`
    );

    await expect(run(env())).resolves.toMatchObject({ processedRows: 1 });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, attempt_count FROM core_event_outbox
            WHERE outbox_kind = 'account_routing'`
        )
        .get()
    ).toEqual({ status: 'succeeded', attempt_count: 5 });
  });

  it('leaves an unexpired lease untouched and passes the source-shard cursor to Control', async () => {
    insertOutbox(value, { status: 'leased', attemptCount: 2 });
    tenantDatabase.exec(
      `UPDATE core_event_outbox
          SET lease_owner = 'current-owner', lease_expires_at = ${NOW + 60}
        WHERE outbox_kind = 'account_routing'`
    );
    const workerEnv = env();

    await expect(run(workerEnv, { after_shard_id: 'users-0' })).resolves.toEqual({
      cursor: { after_shard_id: 'users-1' },
      processedRows: 0,
    });
    expect(workerEnv.CONTROL?.listAccountDirectorySourceShards).toHaveBeenCalledWith({
      afterShardId: 'users-0',
      limit: 1,
    });
    expect(
      tenantDatabase
        .prepare(
          `SELECT status, attempt_count, lease_owner FROM core_event_outbox
            WHERE outbox_kind = 'account_routing'`
        )
        .get()
    ).toEqual({ status: 'leased', attempt_count: 2, lease_owner: 'current-owner' });
  });
});
