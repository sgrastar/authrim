/**
 * The account deletion runner over real schemas (Core, PII, Admin and a tenant metadata database;
 * every current D1 migration on SQLite, foreign keys on), each through the real D1Adapter over a
 * D1-like binding: a batch commits, then `expectedRowsAffected` is checked (the post-commit
 * row-count model of D1; a SQL error rolls the batch back).
 */
import { vi } from 'vitest';
import {
  ACCOUNT_LIFECYCLE_OPERATION_ID,
  accountIdentifierWriteBanStatement,
  adoptCoreLifecycle,
  createLookupBlindIndexes,
  createMemoryAccountLifecycleAuditStore,
  ensureDatabaseAdapter,
  systemLifecycleAuditActor,
  type AccountAuthenticationSnapshot,
  type AccountAuthStateFollower,
  type AccountDirectoryPublication,
  type DatabaseAdapter,
  type LookupBlindIndexKey,
} from '@authrim/ar-lib-core';
import { readCurrentStreamSql } from '../../../../../test/helpers/migration-source.mjs';
import { renderPortableMigrationSql } from '../../../../ar-lib-core/dist/migrations/sql-portability';
import type { AccountDeletionPorts, AccountDeletionRequest } from '../../account-deletion-runner';
import { d1OverSqlite } from './d1-over-sqlite';
import { DatabaseSync, type SQLiteDatabase } from '../test-sqlite';

export const TENANT = 'tenant-a';
export const KEYS: LookupBlindIndexKey[] = [
  { generation: 1, secret: 'lookup-key-a-0123456789abcdef0123456789abcdef' },
];
export const ROUTE = {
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

const MIGRATIONS = new URL('../../../../../migrations/', import.meta.url);

function open(family: string): SQLiteDatabase {
  const db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(new URL(`${family}/d1/`, MIGRATIONS))) {
    db.exec(renderPortableMigrationSql(sql, 'sqlite'));
  }
  db.exec('PRAGMA foreign_keys = ON');
  return db;
}

export interface Store {
  db: SQLiteDatabase;
  adapter: DatabaseAdapter;
}

function store(family: string, name: string): Store {
  const db = open(family);
  return { db, adapter: ensureDatabaseAdapter(d1OverSqlite(db), name) };
}

/**
 * The operation id rule every runtime's authentication state store applies to a lifecycle
 * operation (SessionRevocationStore, the AWS state store): a fake that skipped it hid a finalize
 * id the stores refused.
 */
function requireLifecycleOperationId(operationId: string | null): void {
  if (operationId !== null && !ACCOUNT_LIFECYCLE_OPERATION_ID.test(operationId))
    throw new Error('account_authentication_operation_id_invalid');
}

/** The authentication state, following the shared adopt rule. */
export function followerFake(): AccountAuthStateFollower {
  let state: AccountAuthenticationSnapshot = {
    revokedAfterMs: null,
    lastLoginAtMs: null,
    lifecycle: null,
    lifecycleVersionMs: null,
    lifecycleOperationId: null,
  };
  return {
    async adopt(input) {
      requireLifecycleOperationId(input.operationId);
      const next = adoptCoreLifecycle(state, input);
      if (next) state = next;
      return { state, endedSessionIds: [] };
    },
  };
}

export interface DeletionFixture {
  core: Store;
  pii: Store;
  admin: Store;
  metadata: Store;
  now: { ms: number };
  /** The lifecycle audit records the runs wrote (intents and outcomes). */
  auditStore: ReturnType<typeof createMemoryAccountLifecycleAuditStore>;
  endSessions: ReturnType<typeof vi.fn>;
  sessionsEnded: ReturnType<typeof vi.fn>;
  attemptImmediate: ReturnType<typeof vi.fn>;
  ports(overrides?: Partial<AccountDeletionPorts>, userId?: string): AccountDeletionPorts;
  request(
    kind?: 'delete' | 'anonymize',
    overrides?: Partial<AccountDeletionRequest>
  ): AccountDeletionRequest;
  seedAccount(
    userId: string,
    options?: { published?: boolean; subjectId?: string; creationStatus?: string }
  ): Promise<void>;
  seedPersonalData(userId: string, options?: { email?: string }): void;
  close(): void;
}

export function deletionFixture(options: { sameMetadataDb?: boolean } = {}): DeletionFixture {
  const core = store('core', 'test-core');
  core.db
    .prepare(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
       VALUES (?, ?, ?, ?, 1, 1)`
    )
    .run(TENANT, `code-${TENANT}`, `key-${TENANT}`, `Tenant ${TENANT}`);
  const pii = store('pii', 'test-pii');
  const adminDb = open('admin');
  const admin = {
    db: adminDb,
    adapter: ensureDatabaseAdapter(d1OverSqlite(adminDb), 'test-admin'),
  };
  const metadata = options.sameMetadataDb ? core : store('core', 'test-metadata');
  const now = { ms: 1_800_000_000_000 };
  const auditStore = createMemoryAccountLifecycleAuditStore();
  // Ends sessions as the state store's lifecycle transition does: its operation id rule first.
  const endSessions = vi.fn(async (input: { operationId: string }) => {
    requireLifecycleOperationId(input.operationId);
  });
  const sessionsEnded = vi.fn(async () => undefined);
  const attemptImmediate = vi.fn(async () => undefined);
  const currentUser = { id: 'user-a' };
  let closed = false;

  return {
    core,
    pii,
    admin,
    metadata,
    now,
    auditStore,
    endSessions,
    sessionsEnded,
    attemptImmediate,
    ports(overrides = {}, userId = currentUser.id) {
      return {
        stores: {
          core: core.adapter,
          pii: pii.adapter,
          admin: admin.adapter,
          metadata: metadata.adapter,
        },
        authState: followerFake(),
        auditStore,
        readKeys: async () => KEYS,
        endSessions,
        sessionsEnded,
        // AIE's ban mode as far as the Admin rows go (the HMAC retirement needs the key manager,
        // covered by account-identifier-ban.test.ts): the ban, then the account's values erased.
        eraseIdentifierValues: async () => {
          const ban = accountIdentifierWriteBanStatement({
            tenantId: TENANT,
            userId,
            now: now.ms,
          });
          await admin.adapter.execute(ban.sql, ban.params);
          await admin.adapter.execute(
            `DELETE FROM mapped_identifiers WHERE tenant_id = ? AND account_id = ?
               AND record_kind IN ('stored_value', 'source_value', 'exception')`,
            [TENANT, userId]
          );
        },
        attemptImmediate,
        tenantRetentionDays: async () => 30,
        systemActor: systemLifecycleAuditActor('account-deletion-recovery'),
        now: () => now.ms,
        ...overrides,
      };
    },
    request(kind = 'delete', overrides = {}) {
      return {
        kind,
        source: kind === 'anonymize' ? 'admin_user_anonymize' : 'admin_user_delete',
        deletedBy: 'admin-1',
        reason: 'user_request',
        tombstone: {
          emailIndex: 'email-index-a',
          retentionDays: 30,
          metadata: { source: kind === 'anonymize' ? 'admin_user_anonymize' : 'admin_user_delete' },
        },
        actor: systemLifecycleAuditActor('test-admin'),
        requestedVersionMs: now.ms,
        newRequest: true,
        ...overrides,
      };
    },
    async seedAccount(userId, seedOptions = {}) {
      currentUser.id = userId;
      const accountId = `account:${userId}`;
      const subjectId = seedOptions.subjectId ?? `subject:${userId}`;
      core.db
        .prepare(
          `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, created_at, updated_at)
           VALUES (?, ?, 'person', 'active', 1, 1) ON CONFLICT (id) DO NOTHING`
        )
        .run(subjectId, TENANT);
      core.db
        .prepare(
          `INSERT INTO identity_accounts (
             id, tenant_id, account_type, lifecycle_state, user_id, primary_subject_id,
             directory_publication_state, account_route_generation, custom_fields_json,
             created_at, updated_at
           ) VALUES (?, ?, 'user', 'active', ?, ?, ?, 1, '{"tier":"gold"}', 1, 1)`
        )
        .run(
          accountId,
          TENANT,
          userId,
          subjectId,
          seedOptions.published === false ? 'pending' : 'active'
        );
      const publication: AccountDirectoryPublication = {
        operationId: `account-create-${userId}`,
        tenantId: TENANT,
        accountId,
        idempotencyKey: `account-create:${'c'.repeat(64)}`,
        routeProjection: ROUTE,
        indexes: await createLookupBlindIndexes('account_id', accountId, KEYS),
      };
      core.db
        .prepare(
          `INSERT INTO core_event_outbox (
             id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
             route_generation, route_schema_version, hmac_key_generation, payload_json, status,
             attempt_count, created_at, updated_at
           ) VALUES (?, ?, 'account_routing', 'account.routing', 'account_created', 'account', ?,
                     1, 1, 1, ?, ?, 0, 1, 1)`
        )
        .run(
          `account-routing:${userId}`,
          TENANT,
          accountId,
          JSON.stringify(publication),
          seedOptions.creationStatus ?? (seedOptions.published === false ? 'prepared' : 'succeeded')
        );
    },
    seedPersonalData(userId, data = {}) {
      const accountId = `account:${userId}`;
      pii.db
        .prepare(
          `INSERT INTO account_pii_records (
             tenant_id, account_id, user_id, subject_id, lifecycle_state, email, display_name,
             claims_json, custom_attributes_json, version, created_at, updated_at
           ) VALUES (?, ?, ?, ?, 'active', ?, 'Person A', '{"given_name":"A"}', '{"x":1}', 1, 1, 1)`
        )
        .run(TENANT, accountId, userId, `subject:${userId}`, data.email ?? 'a@example.com');
      pii.db
        .prepare(
          `INSERT INTO linked_identities (id, tenant_id, account_id, user_id, provider_id, provider_user_id, linked_at)
           VALUES (?, ?, ?, ?, 'https://idp.example.com', ?, 1)`
        )
        .run(`link-${userId}`, TENANT, accountId, userId, `idp-${userId}`);
      pii.db
        .prepare(
          `INSERT INTO screen_responses (id, tenant_id, account_id, user_id, screen_id, screen_key, answers_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'screen-1', 'terms', '{"agree":true}', 1, 1)`
        )
        .run(`screen-${userId}`, TENANT, accountId, userId);
      pii.db
        .prepare(
          `INSERT INTO pii_identity_operations (
             operation_id, tenant_id, operation_kind, account_id, user_id, state,
             challenge_verifier, raw_payload_json, attempt_count, attempt_limit, expires_at,
             created_at, updated_at
           ) VALUES (?, ?, 'identifier_challenge', ?, ?, 'sent', 'verifier', '{"email":"b@example.com"}',
                     0, 5, 9999999999, 1, 1)`
        )
        .run(`challenge-${userId}`, TENANT, userId, userId);
      core.db
        .prepare(
          `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, public_key, rp_id, created_at)
           VALUES (?, ?, ?, ?, 'key', 'login.example.com', 1)`
        )
        .run(`passkey-${userId}`, TENANT, userId, `credential-${userId}`);
      core.db
        .prepare(
          `INSERT INTO sessions (id, tenant_id, user_id, expires_at, created_at)
           VALUES (?, ?, ?, 9999999999, 1)`
        )
        .run(`session-${userId}`, TENANT, userId);
      admin.db
        .prepare(
          `INSERT INTO mapped_identifiers (
             id, tenant_id, record_kind, scope_name, audience, account_id, identifier_value,
             created_at, updated_at
           ) VALUES (?, ?, 'stored_value', 'store-1', 'client-1', ?, 'employee-42', 1, 1)`
        )
        .run(`mapped-${userId}`, TENANT, userId);
    },
    close() {
      if (closed) return;
      closed = true;
      core.db.close();
      pii.db.close();
      adminDb.close();
      if (!options.sameMetadataDb) metadata.db.close();
    },
  };
}

/** Every row of every table of a database (the post-commit "nothing changed" snapshot). */
export function rowSnapshot(db: SQLiteDatabase): Record<string, unknown[]> {
  const tables = db
    .prepare(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name"
    )
    .all() as Array<{ name: string }>;
  return Object.fromEntries(
    tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()])
  );
}
