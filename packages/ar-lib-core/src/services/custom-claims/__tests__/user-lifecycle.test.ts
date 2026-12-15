// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import { readCurrentStreamSql } from '../../../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../../migrations/sql-portability';
import type { DatabaseAdapter, PreparedStatement } from '../../../db/adapter';
import { adoptCoreLifecycle } from '../../account-lifecycle/adopt';
import type { AccountAuthenticationSnapshot } from '../../../durable-objects/SessionRevocationStore';
import { syncUserLifecycleState } from '../user-lifecycle';
import { createMemoryAccountLifecycleAuditStore } from '../../account-lifecycle/audit-memory';
import { systemLifecycleAuditActor } from '../../account-lifecycle/audit';

const lifecycleAudit = () => ({
  store: createMemoryAccountLifecycleAuditStore(),
  action: 'user.lifecycle_changed' as const,
  actor: systemLifecycleAuditActor('test'),
});
import type { CustomClaimSchema } from '../resolver';

function makeSchema(overrides: Partial<CustomClaimSchema> = {}): CustomClaimSchema {
  return {
    id: 'schema-1',
    tenant_id: 'default',
    field_key: 'department',
    display_label: 'Department',
    field_type: 'string',
    is_pii: 0,
    is_required: 1,
    is_active: 1,
    validation_rules: null,
    include_in_id_token: 0,
    include_in_userinfo: 0,
    include_in_introspection: 0,
    required_scopes: null,
    scope_mode: 'any',
    is_searchable: 1,
    is_exportable: 1,
    is_vc_claim: 0,
    claim_namespace: null,
    description: null,
    display_order: 0,
    schema_version: 1,
    operation_status: 'active',
    operation_detail: null,
    created_by: null,
    created_at: 0,
    updated_at: 0,
    ...overrides,
  };
}

function createMockCoreDb(
  state: {
    schemas: CustomClaimSchema[];
    userCustomFields: Map<string, Record<string, string>>;
    lifecycleStates: Map<string, string | null>;
    subjectLifecycleStates?: Map<string, string | null>;
    directoryPublicationStates?: Map<string, string | null>;
    accountUpdatedAt?: Map<string, number>;
  },
  operations?: string[]
) {
  return {
    prepare: vi.fn((sql: string) => ({
      bind: vi.fn((...args: unknown[]) => ({
        all: vi.fn(async () => {
          if (sql.includes('FROM custom_claim_schemas')) {
            return { results: state.schemas };
          }

          if (sql.includes('FROM user_custom_fields')) {
            const [_tenantId, userIdArg, ...fieldNames] = args;
            const userId = String(userIdArg);
            const values = state.userCustomFields.get(userId) || {};
            const results = Object.entries(values)
              .filter(([fieldName]) => fieldNames.length === 0 || fieldNames.includes(fieldName))
              .map(([field_name, field_value]) => ({ field_name, field_value }));
            return { results };
          }

          return { results: [] };
        }),
        first: vi.fn(async () => {
          if (sql.includes('SELECT custom_fields_json FROM identity_accounts')) {
            const [_tenantId, userIdArg] = args;
            const userId = String(userIdArg);
            return {
              custom_fields_json: JSON.stringify(state.userCustomFields.get(userId) || {}),
            };
          }
          if (sql.includes('FROM identity_accounts account')) {
            const [userIdArg] = args;
            const userId = String(userIdArg);
            return {
              id: `account-${userId}`,
              lifecycle_state: state.lifecycleStates.get(userId) ?? null,
              subject_lifecycle_state: state.subjectLifecycleStates?.get(userId) ?? 'active',
              directory_publication_state:
                state.directoryPublicationStates?.get(userId) ?? 'active',
              account_updated_at: state.accountUpdatedAt?.get(userId) ?? 1_000,
            };
          }

          return null;
        }),
        run: vi.fn(async () => {
          if (sql.includes('UPDATE identity_accounts SET lifecycle_state = ?')) {
            operations?.push('d1');
            const [lifecycleState, _updatedAt, accountId] = args;
            const userId = String(accountId).replace(/^account-/, '');
            state.lifecycleStates.set(
              userId,
              typeof lifecycleState === 'string' ? lifecycleState : null
            );
            return { success: true, meta: { changes: 1 } };
          }

          return { success: true };
        }),
      })),
    })),
  } as unknown as D1Database;
}

interface Sqlite {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint };
  };
  close(): void;
}

const CORE_MIGRATIONS = new URL('../../../../../../migrations/core/d1/', import.meta.url);
const open: Sqlite[] = [];
afterEach(() => {
  for (const db of open.splice(0)) db.close();
});

/** The tenant Core with every D1 migration applied, one account (with its subject) seeded. */
function stateStore(accountLifecycle: string, subjectLifecycle = accountLifecycle) {
  // eslint-disable-next-line @typescript-eslint/no-unsafe-call -- node:sqlite is untyped here
  const db = new DatabaseSync(':memory:') as Sqlite;
  open.push(db);
  for (const sql of readCurrentStreamSql(CORE_MIGRATIONS))
    db.exec(renderPortableMigrationSql(sql, 'sqlite'));
  db.exec('PRAGMA foreign_keys = ON');
  db.prepare(
    `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, created_at, updated_at)
     VALUES ('subject-1', 'default', 'person', ?, 1, 1)`
  ).run(subjectLifecycle);
  db.prepare(
    `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
       primary_subject_id, directory_publication_state, created_at, updated_at)
     VALUES ('account:user-1', 'default', 'user', ?, 'user-1', 'subject-1', 'active', 1, 1)`
  ).run(accountLifecycle);
  const values = (params: unknown[] = []) => params.map((v) => (v === undefined ? null : v));
  const adapter = {
    query: async (sql: string, params?: unknown[]) => db.prepare(sql).all(...values(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      db.prepare(sql).get(...values(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => ({
      success: true,
      rowsAffected: Number(db.prepare(sql).run(...values(params)).changes),
    }),
    batch: async (statements: PreparedStatement[]) => {
      db.exec('BEGIN');
      try {
        const results = statements.map((statement) => ({
          success: true,
          rowsAffected: Number(db.prepare(statement.sql).run(...values(statement.params)).changes),
        }));
        db.exec('COMMIT');
        statements.forEach((statement, index) => {
          if (
            statement.expectedRowsAffected !== undefined &&
            results[index].rowsAffected !== statement.expectedRowsAffected
          )
            throw new Error('database_batch_rows_affected_mismatch');
        });
        return results;
      } catch (error) {
        try {
          db.exec('ROLLBACK');
        } catch {
          /* committed already */
        }
        throw error;
      }
    },
    transaction: async () => {
      throw new Error('unused');
    },
    isHealthy: async () => ({ healthy: true, latencyMs: 0 }),
    close: async () => undefined,
    getType: () => 'sqlite',
  } as unknown as DatabaseAdapter;
  const row = () =>
    db
      .prepare(
        `SELECT a.lifecycle_state AS account, s.lifecycle_state AS subject
           FROM identity_accounts a JOIN identity_subjects s ON s.id = a.primary_subject_id`
      )
      .get() as { account: string; subject: string };
  return { db, adapter, row };
}

/** The account's authentication state (one DO), following Core by the shared adopt rule. */
function authenticationEnv(order: string[], store: { row: () => { account: string } }) {
  let state: AccountAuthenticationSnapshot = {
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: 'active',
    lifecycleVersionMs: 1,
    lifecycleOperationId: null,
  };
  const adopted: string[] = [];
  const env = {
    SESSION_REVOCATION_STORE: {
      idFromName: (name: string) => name,
      get: () => ({
        adoptCoreLifecycleRpc: async (
          _tenant: string,
          _user: string,
          _account: string,
          lifecycle: NonNullable<AccountAuthenticationSnapshot['lifecycle']>,
          versionMs: number,
          operationId: string | null
        ) => {
          order.push(`adopt ${lifecycle} (core ${store.row().account})`);
          adopted.push(lifecycle);
          const next = adoptCoreLifecycle(state, { lifecycle, versionMs, operationId });
          if (next) state = next;
          return { state, endedSessions: [], changed: next !== null };
        },
      }),
    },
  } as never;
  return { env, adopted, current: () => state };
}

const missing = () => ({
  schemas: [makeSchema()],
  userCustomFields: new Map<string, Record<string, string>>(),
  lifecycleStates: new Map<string, string | null>(),
});
const present = () => ({
  schemas: [makeSchema()],
  userCustomFields: new Map<string, Record<string, string>>([
    ['user-1', { department: 'Engineering' }],
  ]),
  lifecycleStates: new Map<string, string | null>(),
});

describe('user-lifecycle', () => {
  it('materializes incomplete when required custom claims are missing', async () => {
    const store = stateStore('active');
    const result = await syncUserLifecycleState({
      lifecycleAudit: lifecycleAudit(),
      db: createMockCoreDb(missing()),
      stateDb: store.adapter,
      tenantId: 'default',
      userId: 'user-1',
    });
    expect(result.lifecycleState).toBe('incomplete');
    expect(result.missingRequiredFields).toEqual([
      { fieldKey: 'department', label: 'Department', fieldType: 'string' },
    ]);
    // The account only: the subject keeps its own state.
    expect(store.row()).toEqual({ account: 'incomplete', subject: 'active' });
  });

  it('materializes active when all required custom claims are present', async () => {
    const store = stateStore('incomplete', 'active');
    const result = await syncUserLifecycleState({
      lifecycleAudit: lifecycleAudit(),
      db: createMockCoreDb(present()),
      stateDb: store.adapter,
      tenantId: 'default',
      userId: 'user-1',
    });
    expect(result).toEqual({ lifecycleState: 'active', missingRequiredFields: [] });
    expect(store.row().account).toBe('active');
  });

  it('never moves an account being deleted, or deleted, back to another state', async () => {
    for (const removed of ['deleting', 'deleted']) {
      const store = stateStore(removed);
      await expect(
        syncUserLifecycleState({
          lifecycleAudit: lifecycleAudit(),
          db: createMockCoreDb(present()),
          stateDb: store.adapter,
          tenantId: 'default',
          userId: 'user-1',
        })
      ).rejects.toThrow();
      expect(store.row().account).toBe(removed);
    }
  });

  it('never lifts a restriction when required claims complete', async () => {
    for (const restricted of ['suspended', 'locked', 'deprovisioned']) {
      const store = stateStore(restricted);
      const order: string[] = [];
      const auth = authenticationEnv(order, store);
      await syncUserLifecycleState({
        lifecycleAudit: lifecycleAudit(),
        db: createMockCoreDb(present()),
        stateDb: store.adapter,
        tenantId: 'default',
        userId: 'user-1',
        accountAuthenticationEnv: auth.env,
      });
      expect(store.row()).toEqual({ account: restricted, subject: restricted });
      // The authentication state is settled to Core's restriction, not enabled.
      expect(auth.current().lifecycle).not.toBe('active');
    }
  });

  it('reads schemas and custom data apart from the lifecycle state backend', async () => {
    const store = stateStore('incomplete', 'active');
    const result = await syncUserLifecycleState({
      lifecycleAudit: lifecycleAudit(),
      db: createMockCoreDb({ ...present(), schemas: [] }),
      schemaDb: createMockCoreDb({ ...missing() }),
      stateDb: store.adapter,
      tenantId: 'default',
      userId: 'user-1',
    });
    expect(result.lifecycleState).toBe('active');
    expect(store.row().account).toBe('active');
  });

  it('decides on Core first; the authentication state follows (restricting and enabling)', async () => {
    const store = stateStore('active');
    const order: string[] = [];
    const auth = authenticationEnv(order, store);
    await syncUserLifecycleState({
      lifecycleAudit: lifecycleAudit(),
      db: createMockCoreDb(missing()),
      stateDb: store.adapter,
      tenantId: 'default',
      userId: 'user-1',
      accountAuthenticationEnv: auth.env,
    });
    // The settle of the snapshot read, then the follower after Core committed.
    expect(order.at(-1)).toBe('adopt inactive (core incomplete)');
    expect(auth.current().lifecycle).toBe('inactive');
    await syncUserLifecycleState({
      lifecycleAudit: lifecycleAudit(),
      db: createMockCoreDb(present()),
      stateDb: store.adapter,
      tenantId: 'default',
      userId: 'user-1',
      accountAuthenticationEnv: auth.env,
    });
    expect(order.at(-1)).toBe('adopt active (core active)');
    expect(auth.current().lifecycle).toBe('active');
  });

  it('does not enable authentication when required claims complete on a suspended subject', async () => {
    const store = stateStore('incomplete', 'suspended');
    const order: string[] = [];
    const auth = authenticationEnv(order, store);
    await syncUserLifecycleState({
      lifecycleAudit: lifecycleAudit(),
      db: createMockCoreDb(present()),
      stateDb: store.adapter,
      tenantId: 'default',
      userId: 'user-1',
      accountAuthenticationEnv: auth.env,
    });
    expect(store.row()).toEqual({ account: 'active', subject: 'suspended' });
    expect(auth.adopted.at(-1)).toBe('suspended');
    expect(auth.current().lifecycle).toBe('suspended');
  });

  it('repairs an authentication state behind Core when the account already holds the stage', async () => {
    const store = stateStore('incomplete', 'active');
    const order: string[] = [];
    const auth = authenticationEnv(order, store);
    await syncUserLifecycleState({
      lifecycleAudit: lifecycleAudit(),
      db: createMockCoreDb(missing()),
      stateDb: store.adapter,
      tenantId: 'default',
      userId: 'user-1',
      accountAuthenticationEnv: auth.env,
    });
    expect(auth.adopted).toEqual(['inactive']);
    expect(store.row().account).toBe('incomplete');
  });
});
