// Ending a user's sign-ins, the user's roles and groups, and the views of a suspended or locked
// user, on a fresh environment composed with the tenants profile (`m6_tenants`, mode `read_write`;
// all but the sign-ins with `m5_users` too), end to end inside this runtime over SQLite stand-ins
// for its five databases and in-memory ones for its transient state. The same requests run on
// PostgreSQL, with the real state stores and roles, in admin-fresh-http.users.postgres.test.ts.
import { resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core/db/adapter';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { buildInitialAccountDirectoryPublication } from '../../../ar-management/src/account-directory-producer';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import {
  ADMIN_ORIGIN,
  enrolAndSignInFirstAdmin,
  ORIGIN_VERIFY,
  sendAdminRequest,
} from '../__tests__/service-flow-screen-pages';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { testRoleAndGroupWrites } from '../__tests__/role-group-writes';
import { testRoleRuleWrites } from '../__tests__/role-rule-writes';
import { testSigningKeyWrites } from '../__tests__/signing-key-writes';
import { testUserRoleAssignments, type UserAuditEvent } from '../__tests__/user-role-assignments';
import { testInactiveUserViews } from '../__tests__/user-inactive-views';
import { testEndingUserSignIns } from '../__tests__/user-sign-in-ends';
import { createAuthRuntimePorts, type CreateAuthRuntimePortsInput } from '../auth-runtime';
import { createAwsSamlRuntime } from '../http-runtime';
import { emailDomainHashSecretOf, ensureExternalIdpTokenKey } from '../keys/external-idp-token-key';
import { initializeSigningKeys } from '../keys/signing-key-seed';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';

const REPO_ROOT = resolve(__dirname, '../../../..');

function migrated(family: 'admin' | 'core' | 'pii' | 'control' | 'lookup') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  if (family === 'core') db.exec('PRAGMA foreign_keys = ON');
  return sqliteAdapter(db);
}

const admin = migrated('admin');
const coreDatabase = migrated('core');
const core = Object.assign(coreDatabase, {
  // The PostgreSQL adapter's consent transactions; SQLite runs the plan as one batch.
  statementConsentAtomicCapability: () => ({
    dialect: 'd1' as const,
    readOperation: (sql: string, params: unknown[]) => coreDatabase.queryOne(sql, params),
    executeStatementConsentBatch: async (statements: PreparedStatement[]) => {
      await coreDatabase.batch(statements);
    },
  }),
});
const pii = migrated('pii');
const lookup = migrated('lookup');
const adapters: Record<string, DatabaseAdapter> = {
  'postgresql://runtime@db/admin': admin,
  'postgresql://reader@db/core': core,
  'postgresql://writer@db/core': core,
  'postgresql://reader@db/pii': pii,
  'postgresql://writer@db/pii': pii,
  'postgresql://runtime@db/control': migrated('control'),
  'postgresql://writer@db/lookup': lookup,
};
const keys = new Map<string, string>();
const state = {
  putKey: vi.fn(async (input: { key: string; value: string }) => {
    keys.set(input.key, input.value);
  }),
  getKey: vi.fn(async (input: { key: string }) => keys.get(input.key) ?? null),
  deleteKey: vi.fn(async (input: { key: string }) => keys.delete(input.key)),
};
const allow = vi.fn(async () => ({
  allowed: true,
  remaining: 99,
  resetAt: Date.now() / 1000 + 60,
}));

interface Account {
  lifecycle: string;
  revokedAfterMs: number | null;
  lastLoginAtMs: number;
}
const accounts = new Map<string, Account>();
const sessions = new Map<string, Record<string, unknown>>();
const families = new Map<string, { userId: string; clientId: string }>();
/** The transient state the ports below are built over, by the rules of the PostgreSQL stores. */
const authInput = {
  state: {
    async createSession(input: Record<string, unknown> & { ttlMs: number }) {
      const account = accounts.get(String(input.userId));
      if (!account) throw new Error('Session unavailable or ID already exists');
      const now = Date.now();
      const bound = Math.max(now, (account.revokedAfterMs ?? 0) + 1);
      account.lastLoginAtMs = Math.max(account.lastLoginAtMs, bound);
      const { ttlMs, ...rest } = input;
      const row = {
        ...rest,
        createdAt: now,
        expiresAt: now + ttlMs,
        revocationBoundAtMs: bound,
      };
      sessions.set(String(input.sessionId), row);
      return row;
    },
    getSession: async (input: { sessionId: string }) => sessions.get(input.sessionId) ?? null,
    deleteSession: async (input: { sessionId: string }) => sessions.delete(input.sessionId),
  },
  accountAuthentication: {
    getAccountStateRpc: async (_tenantId: string, userId: string) =>
      accounts.get(userId) ?? { lifecycle: null, revokedAfterMs: null },
    initializeAccountStateRpc: async (_tenantId: string, userId: string) => {
      accounts.set(userId, { lifecycle: 'active', revokedAfterMs: null, lastLoginAtMs: 0 });
    },
    adoptCoreLifecycleRpc: async (
      _tenantId: string,
      userId: string,
      _account: string,
      lifecycle: string
    ) => {
      // As the PostgreSQL store: a different lifecycle replaces the stored one, and a denying one
      // moves the revocation epoch past every bound handed out (the shared nextRevocationEpoch).
      const current = accounts.get(userId);
      const changed = current?.lifecycle !== lifecycle;
      if (changed)
        accounts.set(userId, {
          lifecycle,
          revokedAfterMs:
            lifecycle === 'active'
              ? (current?.revokedAfterMs ?? null)
              : Math.max(
                  (current?.revokedAfterMs ?? 0) + 2,
                  (current?.lastLoginAtMs ?? 0) + 1,
                  Date.now()
                ),
          lastLoginAtMs: current?.lastLoginAtMs ?? 0,
        });
      return { state: accounts.get(userId), endedSessions: [], changed };
    },
    revokeAllRpc: async (_tenantId: string, userId: string, _account: string, at: number) => {
      const account = accounts.get(userId);
      if (!account) return null;
      account.revokedAfterMs = Math.max(
        (account.revokedAfterMs ?? 0) + 2,
        account.lastLoginAtMs + 1,
        at
      );
      return { revokedAfterMs: account.revokedAfterMs };
    },
  },
  authorizationCodes: { store: vi.fn() },
  rateLimit: { check: allow },
  replayGuard: { record: vi.fn(), isRecorded: vi.fn() },
  refreshTokens: {
    forFamily: ({ clientId }: { clientId: string }) => ({
      createFamilyRpc: async ({ userId }: { userId: string }) => {
        families.set(`${userId} ${clientId}`, { userId, clientId });
        return {};
      },
      getFamilyRpc: async (userId: string) => families.get(`${userId} ${clientId}`) ?? null,
    }),
    async revokeUserFamilies(input: { userId: string; clientId?: string }) {
      let revoked = 0;
      for (const [key, family] of families)
        if (
          family.userId === input.userId &&
          (input.clientId === undefined || family.clientId === input.clientId)
        ) {
          families.delete(key);
          revoked += 1;
        }
      return { revoked };
    },
    pruneExpired: async () => 0,
  },
  lifecycleCore: null,
  revocationCore: async () => core,
} as unknown as CreateAuthRuntimePortsInput;
const auth = createAuthRuntimePorts(authInput);
/** What the end-user audit writer was given, as its table would hold it. */
const auditEvents: UserAuditEvent[] = [];
const audit = createPostgresAuditRuntimePorts(
  {
    query: vi.fn(async (_sql: string, values: unknown[]) => {
      auditEvents.push(JSON.parse(String(values[4])) as UserAuditEvent);
      return { rows: [{ id: values[1] }], rowCount: 1 } as never;
    }),
  },
  '*'
);
const store = generateAwsAdminAuditLogStore();
const { port: dataKeys } = memoryKms();

function runtime(profile: 'm0_setup' | 'm5_users' | 'm6_tenants') {
  const users = profile !== 'm0_setup';
  const tenants = profile === 'm6_tenants';
  const served = createAwsFreshAdminRuntime({
    config: { profile, mode: users ? 'read_write' : 'read_only', origin: ADMIN_ORIGIN },
    environmentName: 'env-user-sign-ins-test',
    state,
    rateLimit: { check: allow },
    auth,
    audit,
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
    adminDatabaseUrl: 'postgresql://runtime@db/admin',
    adminCoreDatabaseUrl: 'postgresql://reader@db/core',
    adminPiiDatabaseUrl: 'postgresql://reader@db/pii',
    ...(users
      ? {
          adminCoreWriterDatabaseUrl: 'postgresql://writer@db/core',
          adminLookupWriterDatabaseUrl: 'postgresql://writer@db/lookup',
          adminPiiWriterDatabaseUrl: 'postgresql://writer@db/pii',
          controlDatabaseUrl: 'postgresql://runtime@db/control',
          adminAuditLogStore: store,
          tombstoneHmacKeyring: JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } }),
          issuerOrigin: 'https://id.example.test',
          loginUiOrigin: 'https://login.id.example.test',
        }
      : {}),
    ...(tenants
      ? {
          tenantProvisioning: {
            tokenFamilyId: 'TokenFamilyIdFixture00',
            dataKeys,
          },
        }
      : {}),
    loggingCursorHmacSecret: 'C'.repeat(43),
    assertStateReady: async () => undefined,
    createDatabase: (url: string) => {
      const adapter = adapters[url];
      if (!adapter) throw new Error(`unexpected database ${url}`);
      return adapter;
    },
    // SQLite has no privilege catalogue.
    assertAdminGrantsReady: async () => undefined,
    assertCoreWriterGrantsReady: async () => undefined,
    assertLookupWriterGrantsReady: async () => undefined,
    assertPiiWriterGrantsReady: async () => undefined,
  });
  const { app } = createAwsSamlRuntime({
    tenants: [],
    platformAdmin: {
      tenantId: 'default',
      multiTenant: tenants,
      admin: served,
      ingress: { originVerifySecret: ORIGIN_VERIFY },
    },
  });
  return { admin: served, app };
}

/** An active account as its creation leaves it: Core rows, Lookup rows, PII record. */
async function seedUser(env: Env): Promise<string> {
  const userId = crypto.randomUUID();
  const accountId = `account:${userId}`;
  const now = Date.now();
  const publication = await buildInitialAccountDirectoryPublication(env, {
    tenantId: 'default',
    accountId,
    email: `${userId}@example.test`,
    residencyPolicyId: 'builtin:residency:default',
    residencyPartition: 'default',
    idempotencyKey: `account-create:${userId}`,
    operationId: `op-${userId}`,
  });
  await core.execute(
    `INSERT INTO identity_subjects (id, subject_type, primary_account_id, created_at, updated_at)
     VALUES (?, 'person', ?, ?, ?)`,
    [`subject:${userId}`, accountId, now, now]
  );
  await core.execute(
    `INSERT INTO identity_accounts (id, account_type, user_id, primary_subject_id,
       directory_publication_state, created_at, updated_at)
     VALUES (?, 'user', ?, ?, 'active', ?, ?)`,
    [accountId, userId, `subject:${userId}`, now, now]
  );
  await core.execute(
    `INSERT INTO contact_points (id, subject_id, account_id, contact_type, value_storage_ref,
       is_primary, created_at, updated_at)
     VALUES (?, ?, ?, 'email', ?, 1, ?, ?)`,
    [
      `contact:${userId}`,
      `subject:${userId}`,
      accountId,
      `canonical-sensitive://default/${userId}/email`,
      now,
      now,
    ]
  );
  await core.execute(
    `INSERT INTO core_event_outbox (
       id, tenant_id, outbox_kind, topic, event_type, subject_type, subject_id,
       route_generation, route_schema_version, hmac_key_generation, payload_json, status,
       attempt_count, created_at, updated_at
     ) VALUES (?, 'default', 'account_routing', 'account.routing', 'account_created', 'account', ?,
               1, 1, 1, ?, 'succeeded', 0, ?, ?)`,
    [`account-routing:${userId}`, accountId, JSON.stringify(publication), now, now]
  );
  for (const index of publication.indexes)
    await lookup.execute(
      `INSERT INTO lookup_identifiers (
         virtual_bucket, index_kind, normalization_version, hmac_key_generation,
         identifier_blind_digest, tenant_id, account_id, route_schema_version,
         account_route_generation, required_binding_route_generation, residency_policy_id,
         route_projection_json, tenant_lifecycle_state, runtime_route_status, lifecycle_state,
         created_at, updated_at
       ) VALUES (?, ?, ?, ?, ?, 'default', ?, 1, ?, 1, ?, ?, 'active', 'active', 'active', ?, ?)`,
      [
        index.virtualBucket,
        index.indexKind,
        index.normalizationVersion,
        index.hmacKeyGeneration,
        index.digest,
        accountId,
        publication.routeProjection.accountRouteGeneration,
        publication.routeProjection.residencyPolicyId,
        JSON.stringify(publication.routeProjection),
        now,
        now,
      ]
    );
  await pii.execute(
    `INSERT INTO account_pii_records (tenant_id, account_id, user_id, subject_id, email,
       created_at, updated_at)
     VALUES ('default', ?, ?, ?, ?, ?, ?)`,
    [accountId, userId, `subject:${userId}`, `${userId}@example.test`, now, now]
  );
  return userId;
}

describe('what an administrator does to an existing user on a fresh environment', () => {
  const served = runtime('m6_tenants');
  let cookie = '';

  beforeAll(async () => {
    const setup = runtime('m0_setup');
    cookie = await enrolAndSignInFirstAdmin({ admin, setup: setup.app, target: served.app });
    await setup.admin.close();
    // The platform tenant's key state, as maintenance prepares it.
    await initializeSigningKeys({
      adapter: core,
      dataKeys,
      tenantId: 'default',
      now: Date.now(),
    });
  }, 60_000);
  const usersOnly = runtime('m5_users');
  afterAll(async () => {
    await usersOnly.admin.close();
    await served.admin.close();
  });

  // Without the tenants profile there is no tenant runtime registry to find the stores through.
  describe.each([
    ['m5_users', usersOnly],
    ['m6_tenants', served],
  ] as const)('roles and groups at %s', (profile, { admin: composed, app }) => {
    testUserRoleAssignments(() => ({
      send: (path, init) => sendAdminRequest(app, path, { cookie, ...init }),
      createUser: () => seedUser(composed.env()),
      core,
      auditEvents,
      adminEnv: () => composed.env(),
    }));
    testRoleAndGroupWrites(() => ({
      send: (path, init) => sendAdminRequest(app, path, { cookie, ...init }),
      createUser: () => seedUser(composed.env()),
      core,
      auditEvents,
      adminEnv: () => composed.env(),
    }));
    testRoleRuleWrites(
      () => ({
        send: (path, init) => sendAdminRequest(app, path, { cookie, ...init }),
        createUser: () => seedUser(composed.env()),
        core,
        auditEvents,
        adminEnv: () => composed.env(),
        emailDomainHashSecret: async () =>
          emailDomainHashSecretOf(
            await ensureExternalIdpTokenKey({ core, dataKeys, tenantId: 'default' })
          ),
      }),
      { triesRulesOut: profile === 'm6_tenants' }
    );
    testInactiveUserViews(() => ({
      send: (path, init) => sendAdminRequest(app, path, { cookie, ...init }),
      createUser: () => seedUser(composed.env()),
    }));
  });
  testEndingUserSignIns(
    () => ({
      send: (path, init) => sendAdminRequest(served.app, path, { cookie, ...init }),
      createUser: () => seedUser(served.admin.env()),
      core,
      auth,
    }),
    { createdUsersHaveState: false }
  );
  testSigningKeyWrites(() => ({
    send: (path, init) => sendAdminRequest(served.app, path, { cookie, ...init }),
    admin,
    core,
    dataKeys,
    adminEnv: () => served.admin.env(),
  }));
  it.each([
    ['GET', 'status'],
    ['POST', 'rotate'],
    ['POST', 'emergency-rotate'],
  ])('does not serve %s signing-keys/%s at m5_users', async (method, path) => {
    const answer = await sendAdminRequest(usersOnly.app, `/api/admin/signing-keys/${path}`, {
      cookie,
      method,
    });
    expect(answer.status, JSON.stringify(answer.body)).toBe(404);
  });
});
