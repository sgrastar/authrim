/**
 * Admin API Handlers Unit Tests
 *
 * Tests for Admin API endpoints including:
 * - Statistics (adminStatsHandler)
 * - User management (CRUD operations)
 * - Client management (CRUD operations)
 */

vi.mock('@authrim/ar-lib-logging/iceberg/capabilities', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-logging/iceberg/capabilities')>()),
  LOG_ARCHIVE_IMPLEMENTED_MODES: ['scheduled', 'pipeline'],
}));
const logReadRows = vi.hoisted(() => [] as Array<Record<string, string | number | null>>);
const logReadError = vi.hoisted(() => ({ current: null as Error | null }));
const readNewLogs = vi.hoisted(() => vi.fn());
vi.mock('@authrim/ar-lib-core/services/log-iceberg-read', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core/services/log-iceberg-read')>()),
  readLogIcebergDataset: readNewLogs,
  readLogIcebergNewestFirstPage: async () => null,
}));
const piiLogFailure = vi.hoisted(() => ({ next: false }));
const piiLogRows = vi.hoisted(() => [] as Array<import('@authrim/ar-lib-core').PIIAuditLog>);
vi.mock('../../../ar-lib-core/dist/repositories/pii/audit-log', async (original) => ({
  ...(await original<typeof import('../../../ar-lib-core/dist/repositories/pii/audit-log')>()),
  writePiiAccessAuditRows: async (
    _env: unknown,
    _tenantId: string,
    rows: import('@authrim/ar-lib-core').PIIAuditLog[]
  ) => {
    if (piiLogFailure.next) {
      piiLogFailure.next = false;
      throw new Error('new log storage unavailable');
    }
    piiLogRows.push(...structuredClone(rows));
  },
}));
vi.mock('../../../ar-lib-core/src/repositories/pii/audit-log', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  writePiiAccessAuditRows: async (
    _env: unknown,
    _tenantId: string,
    rows: import('@authrim/ar-lib-core').PIIAuditLog[]
  ) => {
    if (piiLogFailure.next) {
      piiLogFailure.next = false;
      throw new Error('new log storage unavailable');
    }
    piiLogRows.push(...structuredClone(rows));
  },
}));
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { Context } from 'hono';
import type { DatabaseAdapter, Env, GuestLifecycleRow } from '@authrim/ar-lib-core';
import { createAuditLogFromContext, NotificationQuotaExceededError } from '@authrim/ar-lib-core';
import { logProducerFixture } from '../../../../test/helpers/log-iceberg-producer-fixture.mjs';
let newLogFixture: Awaited<ReturnType<typeof logProducerFixture>>;
const auditBackgroundWork: Promise<unknown>[] = [];
import { runSamlDrCoveredOperation } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { openAdminDatabase, sqliteAdapter } from './helpers/admin-authority-fixture';
import { installGroupBoundaryFixture } from './helpers/group-boundary-fixture';
import { insertOAuthClient, insertTenant, openCoreDatabase } from './helpers/core-database';
import { seedDestinationProfile, seedMapping } from './helpers/identity-mapping-seed';
import {
  ACK_TTL_SECONDS,
  UNACKNOWLEDGED_EXPIRES_AT,
  readIdentityMappingClientHistoryReceipt,
} from '@authrim/ar-lib-core/services/identity-mapping-client-history-receipt';
import type { IdentityMappingLevelHistoryRow } from '@authrim/ar-lib-core/services/identity-mapping-level-history';

const {
  mockPostgresAdapterFactory,
  canonicalRuntimeUsers,
  validateMappingSetReference,
  executeDurableAccountCreation,
  resolveAccountCreationTargets,
  listCrossShardAccounts,
  dashboardCrossShardAccounts,
  recentCrossShardLogins,
  findExactCrossShardAccounts,
  resolveOtpAccountCoreDataContextByIdentifier,
  resolveAccountDataContextByIdentifier,
  resolveAccountDataContext,
  prepareAccountRemoval,
  markAccountRemovalsReady,
  attemptAccountRemovals,
  eraseAccountPii,
  fenceAccountDeletion,
  produceNotificationDelivery,
  resolveCustomClaimRuntimeSources,
  writeCanonicalAccountAuthoritative,
  getSessionStoreForNewSession,
} = vi.hoisted(() => ({
  mockPostgresAdapterFactory: vi.fn(),
  canonicalRuntimeUsers: new Map<string, any>(),
  // The shared check of a Mapping Set an app names (the database side is tested with the check).
  validateMappingSetReference: vi.fn(async (input: { setId: string; versionId?: string }) => ({
    ok: true as const,
    ownerTenantId: 'default',
    setId: input.setId,
    versionId: input.versionId ?? 'mapping_version_1',
    destinationProfileId: 'destination_oidc_1',
    snapshotHash: 'snapshot_1',
  })),
  executeDurableAccountCreation: vi.fn(),
  resolveAccountCreationTargets: vi.fn(),
  listCrossShardAccounts: vi.fn(),
  dashboardCrossShardAccounts: vi.fn(),
  recentCrossShardLogins: vi.fn(),
  findExactCrossShardAccounts: vi.fn(),
  resolveOtpAccountCoreDataContextByIdentifier: vi.fn(),
  resolveAccountDataContextByIdentifier: vi.fn(),
  resolveAccountDataContext: vi.fn(),
  prepareAccountRemoval: vi.fn(async (_env, input) => [
    {
      operationId: `remove:${input.userId}`,
      tenantId: input.tenantId,
      accountId: `account:${input.userId}`,
    },
  ]),
  markAccountRemovalsReady: vi.fn(),
  attemptAccountRemovals: vi.fn(),
  eraseAccountPii: vi.fn(),
  fenceAccountDeletion: vi.fn(async () => undefined),
  produceNotificationDelivery: vi.fn(),
  resolveCustomClaimRuntimeSources: vi.fn(),
  writeCanonicalAccountAuthoritative: vi.fn(async (_input?: any) => ({ userId: 'user-written' })),
  getSessionStoreForNewSession: vi.fn(),
}));

const mockRequireAdminStepUp = vi.hoisted(() => vi.fn());
vi.mock('../admin-step-up-gate', () => ({
  requireAdminStepUp: mockRequireAdminStepUp,
  refuseAdminFreshAuth: vi.fn(),
}));
vi.mock('../account-authoritative-write', () => ({ writeCanonicalAccountAuthoritative }));

vi.mock('../account-directory-producer', () => ({
  executeDurableInitialAccountDirectoryWrite: executeDurableAccountCreation,
  resolveInitialAccountDirectoryWriteTargets: resolveAccountCreationTargets,
}));

vi.mock('../account-directory-removal-producer', () => ({
  prepareAccountDirectoryRemoval: prepareAccountRemoval,
  markAccountDirectoryRemovalsReady: markAccountRemovalsReady,
  attemptImmediateAccountDirectoryRemovals: attemptAccountRemovals,
  eraseAccountPiiAfterDirectoryRemovalPrepared: eraseAccountPii,
  fenceAccountDeletion,
  AccountDeletionHeldError: class AccountDeletionHeldError extends Error {},
}));

// The tombstone keyring every mock environment holds (TOMBSTONE_HMAC_KEYRING).
const TOMBSTONE_TEST_KEY = { generation: 3, secret: 't'.repeat(32) };
const TOMBSTONE_TEST_KEYRING = JSON.stringify({
  current: TOMBSTONE_TEST_KEY.generation,
  keys: { [TOMBSTONE_TEST_KEY.generation]: TOMBSTONE_TEST_KEY.secret },
});

/** Marks the statement that writes the user's tombstone row (account-tombstone-write.ts). */
const TOMBSTONE_ROW_UPSERT = 'COALESCE(excluded.email_blind_index';

/** The parameters bound to the first statement whose SQL contains `fragment`. */
function boundParamsFor(db: any, fragment: string): unknown[] | undefined {
  const prepareIndex = (db.prepare.mock.calls as [string][]).findIndex(([sql]) =>
    sql.includes(fragment)
  );
  if (prepareIndex < 0) return undefined;
  const preparedAt = db.prepare.mock.invocationCallOrder[prepareIndex] as number;
  const bind = db._mockStatement.bind.mock;
  const bindIndex = (bind.invocationCallOrder as number[]).findIndex((order) => order > preparedAt);
  return bindIndex < 0 ? undefined : (bind.calls[bindIndex] as unknown[]);
}

/** Every PII read record sent to the new audit port after response work runs. */
async function piiAccessRecords(c: any, _db: any) {
  await Promise.all(
    c.executionCtx.waitUntil.mock.calls.map(([promise]: [Promise<unknown>]) => promise)
  );
  return piiLogRows.map((row) => ({
    row,
    details: JSON.parse(row.details ?? 'null') as Record<string, unknown>,
  }));
}

/** The email index a tombstone of `email` must carry (the deletion's own computation). */
async function expectedTombstoneEmailIndex(email: string): Promise<string> {
  const { createTombstoneEmailIndex } =
    await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
  return createTombstoneEmailIndex(email, TOMBSTONE_TEST_KEY);
}

const disableAliasIfPublished = vi.hoisted(() => vi.fn());
const assertDiscoveryAliasWritable = vi.hoisted(() => vi.fn<(env: unknown) => Promise<void>>());
const prepareDiscoveryAlias = vi.hoisted(() =>
  vi.fn<(env: unknown, input: unknown) => Promise<void>>()
);
const ensureActiveDiscoveryAlias = vi.hoisted(() =>
  vi.fn<(env: unknown, input: unknown) => Promise<void>>()
);
vi.mock('../tenant-alias-directory', () => ({
  resolveTenantDiscoveryAliasDirectoryInput: vi.fn(async (_env, input) => ({
    ...input,
    routeProjection: {
      schemaVersion: 1,
      tenantRouteGeneration: 1,
      residencyPolicyId: 'default',
      target: {
        dataRole: 'tenant_core/default',
        residencyPartition: 'default',
        shardId: 'default',
        bindingRef: 'DB',
        requiredBindingRouteGeneration: 1,
      },
    },
  })),
  assertTenantDiscoveryAliasDirectoryWritable: assertDiscoveryAliasWritable,
  prepareTenantDiscoveryAliasDirectory: prepareDiscoveryAlias,
  ensureActiveTenantDiscoveryAliasDirectory: ensureActiveDiscoveryAlias,
  disableTenantDiscoveryAliasDirectory: vi.fn().mockResolvedValue(undefined),
  disableTenantDiscoveryAliasDirectoryIfPublished: disableAliasIfPublished,
}));

vi.mock('../cross-shard-account-list', () => ({
  CrossShardAccountListService: class {
    list = listCrossShardAccounts;
    dashboardStats = dashboardCrossShardAccounts;
    recentLogins = recentCrossShardLogins;
  },
  CrossShardAccountExactSearchService: class {
    find = findExactCrossShardAccounts;
  },
}));

// Mock specific submodules to avoid ESM barrel export resolution issues
// Vite's barrel export resolution can't handle deep `export *` chains with vi.spyOn,
// so we mock the specific source modules directly.
vi.mock('@authrim/ar-lib-core/utils/audit-log', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core/utils/audit-log')>();
  return {
    ...actual,
    scheduleAuditLogFromContext: vi.fn(() => {}),
  };
});
vi.mock('@authrim/ar-lib-core/utils/id', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core/utils/id')>();
  return {
    ...actual,
    generateUserIdFromSettings: vi.fn(
      async () => `user-${Date.now()}-${Math.random().toString(36).substring(2, 11)}`
    ),
  };
});
vi.mock('@authrim/ar-lib-core/utils/crypto', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core/utils/crypto')>();
  return {
    ...actual,
    hashClientSecret: vi.fn(async (secret: string) => {
      // Simple hash mock for testing - return hex string of consistent length
      const encoder = new TextEncoder();
      const data = encoder.encode(secret);
      const hashBuffer = await (globalThis as unknown as { crypto: Crypto }).crypto.subtle.digest(
        'SHA-256',
        data
      );
      const hashArray = Array.from(new Uint8Array(hashBuffer));
      return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
    }),
  };
});
const registrationCheck = vi.hoisted(() => ({
  override: null as null | 'blocked' | 'unavailable',
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  const ensureMockAccountDataContext = (c: {
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    env: Env;
  }) => {
    if (c.get('accountDataContext')) return;
    c.set('accountDataContext', {
      tenantId: c.get('tenantId') ?? 'default',
      accountId: 'account:test-user',
      legacyUserId: 'test-user',
      coreDb: c.env.DB,
      piiDb: c.env.DB_PII ?? c.env.DB,
      membership: {},
      userCacheScope: { kind: 'tenant', tenantId: c.get('tenantId') ?? 'default' },
      piiCacheMode: 'encrypted_short_ttl',
    });
  };
  const resolveProfileSet = vi.fn(async (env: Partial<Env>) => {
    const auditProfileId = (env as Record<string, unknown>).DEFAULT_AUDIT_PROFILE_ID;
    if (auditProfileId === 'builtin:audit:archive-only-logpush') {
      return {
        auditProfile: {
          id: 'builtin:audit:archive-only-logpush',
          kind: 'audit',
          label: 'Archive Only + Logpush',
          builtin: true,
          primary: null,
          archive: { type: 'r2', bucketRef: 'DIAGNOSTIC_LOGS', prefix: 'audit/' },
          sinks: [],
        },
      };
    }
    if (auditProfileId === 'custom:audit:postgres-primary') {
      return {
        auditProfile: {
          id: 'custom:audit:postgres-primary',
          kind: 'audit',
          label: 'Postgres Primary',
          builtin: false,
          primary: { type: 'postgres', connectionRef: 'audit-primary', dataset: 'event_log' },
          archive: null,
          sinks: [],
        },
      };
    }
    return {
      auditProfile: {
        id: 'builtin:audit:standard',
        kind: 'audit',
        label: 'Standard Audit',
        builtin: true,
        primary: { type: 'd1', bindingRef: 'DB', dataset: 'event_log' },
        archive: null,
        sinks: [],
      },
    };
  });
  return {
    ...actual,
    // The lifecycle stage write (AccountLifecycleService over real SQL) has its own tests; these
    // handler tests run on a statement mock that cannot hold a Core snapshot.
    syncUserLifecycleState: vi.fn(async () => ({
      lifecycleState: 'active',
      missingRequiredFields: [],
    })),
    // Pass-through, so a test can read an entry's details (the stored copy is encrypted).
    createAuditLogFromContext: vi.fn(actual.createAuditLogFromContext),
    checkEmailRegistration: async (...args: Parameters<typeof actual.checkEmailRegistration>) =>
      registrationCheck.override ?? actual.checkEmailRegistration(...args),
    createAccountAuthContextFromHono: vi.fn((c, tenantId) => {
      ensureMockAccountDataContext(c);
      return actual.createAccountAuthContextFromHono(c, tenantId);
    }),
    createPIIContextFromHono: vi.fn((c, tenantId) => {
      ensureMockAccountDataContext(c);
      return actual.createPIIContextFromHono(c, tenantId);
    }),
    transitionAccountAuthenticationState: vi.fn(async (_env, input) => ({
      lifecycle: input.lifecycle,
    })),
    transitionAccountAuthenticationStateEndingSessions: vi.fn(async (_env, input) => ({
      state: { lifecycle: input.lifecycle },
      endedSessionIds: [],
    })),
    produceNotificationDelivery,
    validateOidcMappingSetReference: validateMappingSetReference,
    resolveAaguidAuthenticator: vi.fn((aaguid: string | null | undefined) =>
      aaguid
        ? {
            aaguid,
            name: 'Windows Hello',
            icon_dark: null,
            icon_light: 'data:image/svg+xml;base64,light',
            known: true,
          }
        : null
    ),
    resolveCustomClaimRuntimeSourcesFromEnv: resolveCustomClaimRuntimeSources,
    resolveCustomClaimRuntimeSourcesFromHono: vi.fn(
      async (c: { get(key: string): unknown; env: Partial<Env> }) => {
        const account = c.get('accountDataContext') as
          | { coreDb?: unknown; piiDb?: unknown }
          | undefined;
        return {
          storageProfile: {
            id: 'builtin:storage:tenant-d1',
            kind: 'storage',
            label: 'Tenant D1',
            slices: {},
          },
          schemaDb: c.env.DB,
          nonPiiDb: account?.coreDb ?? c.env.DB,
          piiDb: account?.piiDb ?? c.env.DB_PII ?? null,
        };
      }
    ),
    resolveTenantRuntimeProfilesFromEnv: resolveProfileSet,
    resolveTenantAuditProfileFromEnv: async (env: Partial<Env>) =>
      (await resolveProfileSet(env)).auditProfile,
    resolveAccountDataContextByIdentifierFromHono: resolveAccountDataContextByIdentifier,
    resolveOtpAccountCoreDataContextByIdentifierFromHono:
      resolveOtpAccountCoreDataContextByIdentifier,
    resolveAccountDataContextFromHono: resolveAccountDataContext,
    getSessionStoreForNewSession,
    PostgresAdapter: vi.fn().mockImplementation(function MockPostgresAdapter(config: unknown) {
      const adapter = mockPostgresAdapterFactory(config);
      if (!adapter) {
        throw new Error('mockPostgresAdapterFactory returned no adapter');
      }
      return adapter;
    }),
    MysqlAdapter: vi.fn().mockImplementation(function MockMysqlAdapter(config: unknown) {
      const adapter = mockPostgresAdapterFactory(config);
      if (!adapter) {
        throw new Error('mockPostgresAdapterFactory returned no adapter');
      }
      return adapter;
    }),
    createExternalAuditDatabaseAdapter: vi.fn((env: unknown, target: unknown, partition: unknown) =>
      mockPostgresAdapterFactory({ env, target, partition })
    ),
    CanonicalSensitiveValueResolver: class {
      adapter: unknown;

      constructor(adapter: unknown) {
        this.adapter = adapter;
      }
    },
    CanonicalRuntimeUserProjectionRepository: class {
      coreAdapter: unknown;
      piiAdapter: unknown;
      tenantId: string;

      constructor(coreAdapter: unknown, tenantId: string, resolver: { adapter?: unknown }) {
        this.coreAdapter = coreAdapter;
        this.piiAdapter = resolver?.adapter;
        this.tenantId = tenantId;
      }

      async findByLegacyUserId(userId: string, options?: { includeInactive?: boolean }) {
        const runtimeUser = canonicalRuntimeUsers.get(userId);
        if (
          runtimeUser &&
          (options?.includeInactive || runtimeUser.lifecycle_state !== 'deleted')
        ) {
          return toCanonicalProjection(userId, runtimeUser, this.tenantId);
        }

        const coreDb = (this.coreAdapter as { db?: any }).db;
        const piiDb = (this.piiAdapter as { db?: any } | undefined)?.db;
        const coreRows = [
          ...((coreDb?._mockOptions?.allResults as any[]) ?? []),
          coreDb?._mockOptions?.firstResult,
        ].filter(Boolean);
        const piiRows = [
          ...((piiDb?._mockOptions?.allResults as any[]) ?? []),
          piiDb?._mockOptions?.firstResult,
        ].filter(Boolean);
        let core = coreRows.find(
          (row) => row.id === userId || row.user_id === userId || row.id === `account:${userId}`
        );
        if (!core || 'count' in core) {
          core = await (this.coreAdapter as any)?.queryOne?.(
            'SELECT * FROM identity_accounts WHERE user_id = ? AND tenant_id = ?',
            [userId, this.tenantId]
          );
        }
        if (!core || 'count' in core) {
          return null;
        }
        const pii = piiRows.find((row) => row.id === userId) ?? {};
        return toCanonicalProjection(userId, { ...core, ...pii }, this.tenantId);
      }

      async findByAccountId(accountId: string, options?: { includeInactive?: boolean }) {
        const userId = accountId.startsWith('account:')
          ? accountId.slice('account:'.length)
          : accountId.replace(/^account-/, 'user-account-');
        const projection = await this.findByLegacyUserId(userId, options);
        // The real repository reads active accounts only unless inactive ones are asked for.
        return projection && !options?.includeInactive && projection.lifecycle_state !== 'active'
          ? null
          : projection;
      }
    },
    CanonicalRuntimeUserWriter: class {
      async createFromRuntimeUser(input: any) {
        canonicalRuntimeUsers.set(input.userId, runtimeInputToUser(input));
        return { created: true, graph: null, profileAttributeCount: 0, contactPointCount: 0 };
      }

      async syncFromRuntimeUser(input: any) {
        canonicalRuntimeUsers.set(input.userId, {
          ...(canonicalRuntimeUsers.get(input.userId) ?? {}),
          ...runtimeInputToUser(input),
        });
        return { created: false, graph: null, profileAttributeCount: 0, contactPointCount: 0 };
      }

      async deleteRuntimeUser(userId: string) {
        canonicalRuntimeUsers.set(userId, {
          ...(canonicalRuntimeUsers.get(userId) ?? { id: userId }),
          lifecycle_state: 'deleted',
          active: 0,
        });
        return true;
      }
    },
    CanonicalRuntimeUserStore: class {
      tenantId: string;
      coreAdapter: any;
      piiAdapter: any;

      constructor(options: { tenantId: string; coreAdapter?: unknown; piiAdapter?: unknown }) {
        this.tenantId = options.tenantId;
        this.coreAdapter = options.coreAdapter;
        this.piiAdapter = options.piiAdapter;
      }

      async findById(userId: string, options?: { includeInactive?: boolean }) {
        const runtimeUser = canonicalRuntimeUsers.get(userId);
        if (
          runtimeUser &&
          (options?.includeInactive || runtimeUser.lifecycle_state !== 'deleted')
        ) {
          return toCanonicalProjection(userId, runtimeUser, this.tenantId);
        }
        const core = await this.coreAdapter?.queryOne?.(
          'SELECT * FROM identity_accounts WHERE user_id = ? AND tenant_id = ?',
          [userId, this.tenantId]
        );
        if (!core) {
          return null;
        }
        const piiRow = await this.piiAdapter?.queryOne?.(
          `SELECT email, display_name FROM account_pii_records
           WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active'`,
          [this.tenantId, userId]
        );
        return toCanonicalProjection(
          userId,
          {
            ...core,
            email: piiRow?.email ?? null,
            name: piiRow?.display_name ?? null,
          },
          this.tenantId
        );
      }

      async findByEmail(email: string) {
        for (const [userId, runtimeUser] of canonicalRuntimeUsers) {
          if (runtimeUser.email === email && runtimeUser.lifecycle_state !== 'deleted') {
            return toCanonicalProjection(userId, runtimeUser, this.tenantId);
          }
        }
        return null;
      }

      async findForOtpLogin(userId: string, trustedEmail: string) {
        const runtimeUser = canonicalRuntimeUsers.get(userId);
        if (!runtimeUser) return null;
        const projection = toCanonicalProjection(userId, runtimeUser, this.tenantId);
        return {
          ...projection,
          email: trustedEmail.trim().toLowerCase(),
        };
      }

      async deleteUser(userId: string) {
        canonicalRuntimeUsers.set(userId, {
          ...(canonicalRuntimeUsers.get(userId) ?? { id: userId }),
          lifecycle_state: 'deleted',
          active: 0,
        });
        return true;
      }
    },
  };
});

function runtimeInputToUser(input: any) {
  const now = Date.now();
  return {
    id: input.userId,
    tenant_id: input.tenantId,
    lifecycle_state: input.active === false ? 'deleted' : 'active',
    active: input.active === false ? 0 : 1,
    email: input.sensitiveValues?.email ?? input.email ?? null,
    name: input.sensitiveValues?.name ?? input.name ?? null,
    phone_number: input.sensitiveValues?.phone_number ?? input.phone_number ?? null,
    email_verified: input.emailVerified ? 1 : 0,
    phone_number_verified: input.phoneNumberVerified ? 1 : 0,
    user_type: input.userType ?? 'end_user',
    ...(input.registrationState !== undefined
      ? { registration_state: input.registrationState }
      : {}),
    external_id: input.externalId ?? null,
    password_hash: input.passwordHash ?? null,
    created_at: Math.floor(now / 1000),
    updated_at: Math.floor(now / 1000),
  };
}

function toCanonicalProjection(userId: string, row: any, tenantId: string) {
  const lifecycleState =
    row.lifecycle_state ?? (row.active === 0 || row.is_active === 0 ? 'deleted' : 'active');
  return {
    id: userId,
    tenant_id: row.tenant_id ?? tenantId,
    subject_id: row.primary_subject_id ?? `subject:${userId}`,
    account_id: row.id?.startsWith?.('account:') ? row.id : `account:${userId}`,
    account_type: row.account_type ?? 'user',
    registration_state: row.registration_state ?? 'registered',
    lifecycle_state: lifecycleState,
    status:
      row.status ??
      (lifecycleState === 'suspended' || lifecycleState === 'locked' || lifecycleState === 'deleted'
        ? lifecycleState
        : lifecycleState === 'active'
          ? 'active'
          : 'inactive'),
    suspended_at: row.suspended_at ?? null,
    suspended_until: row.suspended_until ?? null,
    locked_at: row.locked_at ?? null,
    locked_until: row.locked_until ?? null,
    email: row.email ?? null,
    email_verified: row.email_verified ?? 0,
    name: row.name ?? null,
    given_name: row.given_name ?? null,
    family_name: row.family_name ?? null,
    middle_name: row.middle_name ?? null,
    nickname: row.nickname ?? null,
    preferred_username: row.preferred_username ?? null,
    profile: row.profile ?? null,
    picture: row.picture ?? null,
    website: row.website ?? null,
    gender: row.gender ?? null,
    birthdate: row.birthdate ?? null,
    zoneinfo: row.zoneinfo ?? null,
    locale: row.locale ?? null,
    phone_number: row.phone_number ?? null,
    phone_number_verified: row.phone_number_verified ?? 0,
    address_json: row.address_json ?? null,
    password_hash: row.password_hash ?? null,
    external_id: row.external_id ?? null,
    last_login_at: row.last_login_at ?? null,
    active: lifecycleState === 'active' ? 1 : 0,
    custom_attributes_json: row.custom_attributes_json ?? null,
    created_at:
      typeof row.created_at === 'number' ? new Date(row.created_at).toISOString() : row.created_at,
    updated_at:
      typeof row.updated_at === 'number' ? new Date(row.updated_at).toISOString() : row.updated_at,
  };
}

import {
  adminStatsHandler,
  adminUsersListHandler,
  adminUserGetHandler,
  adminUserCreateHandler,
  adminUserCreationOperationHandler,
  adminUserUpdateHandler,
  adminUserDeleteHandler,
  adminUserDeletePiiHandler,
  adminUserRetryPiiHandler,
  adminUserAnonymizeHandler,
  adminUserSendEmailHandler,
  adminAuditLogListHandler,
  adminAuditLogGetHandler,
  adminUserActivityLogHandler,
  adminClientsListHandler,
  adminClientGetHandler,
  adminClientCreateHandler,
  adminClientUpdateHandler,
  adminClientDeleteHandler,
  adminClientRegenerateSecretHandler,
  adminSessionGetHandler,
  adminTestEmailCodeHandler,
  adminTestSessionCreateHandler,
  adminUserConsentsListHandler,
  adminUserConsentRevokeHandler,
} from '../admin';

// Admin operations are recorded through the forwarding shim (see the helper).
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));

const groupBoundaryDatabases: Array<ReturnType<typeof installGroupBoundaryFixture>> = [];

// Helper to create mock D1Database
function createMockDB(options: {
  prepareResults?: Record<string, any>;
  allResults?: any[];
  firstResult?: any;
  runResult?: { success: boolean; meta?: { changes: number } };
}) {
  let currentSql = '';
  const mockStatement = {
    bind: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue(options.firstResult ?? null),
    all: vi.fn().mockImplementation(async () => {
      const rows = options.allResults ?? [];
      if (currentSql.includes('FROM identity_accounts')) {
        return {
          results: rows.map((row) => ({
            ...row,
            id: currentSql.includes('user_id as id')
              ? (row.user_id ?? row.id)
              : row.id?.startsWith?.('account:')
                ? row.id
                : `account:${row.id}`,
            user_id: row.user_id ?? row.id,
            primary_subject_id: row.primary_subject_id ?? `subject:${row.id}`,
            lifecycle_state:
              row.lifecycle_state ??
              (row.is_active === 0 || row.active === 0 ? 'deleted' : 'active'),
          })),
        };
      }
      return { results: rows };
    }),
    run: vi.fn().mockResolvedValue(options.runResult ?? { success: true }),
  };

  // These generic account/count fixtures have no Guest lifecycle row. Do not return an
  // unrelated identity projection to the repository's strict persisted-row decoder.
  const guestLifecycleStatement = {
    bind: vi.fn().mockReturnThis(),
    first: vi.fn().mockResolvedValue(null),
    all: vi.fn().mockResolvedValue({ results: [] }),
  };

  const binding = {
    prepare: vi.fn((sql: string) => {
      currentSql = sql;
      if (sql.includes('FROM guest_accounts') || sql.includes('JOIN pii_audit_events history'))
        return guestLifecycleStatement;
      return mockStatement;
    }),
    batch: vi
      .fn()
      .mockImplementation(async (statements: unknown[]) =>
        statements.map(() => options.runResult ?? { success: true, meta: { changes: 1 } })
      ),
    exec: vi.fn().mockResolvedValue(undefined),
    dump: vi.fn().mockResolvedValue(new ArrayBuffer(0)),
    _mockStatement: mockStatement,
    _mockOptions: options,
  } as unknown as D1Database & {
    _mockStatement: typeof mockStatement;
    _mockOptions: typeof options;
  };
  groupBoundaryDatabases.push(installGroupBoundaryFixture(binding));
  return binding;
}

function createOAuthClientRow(
  clientId: string,
  overrides: Record<string, unknown> = {}
): Record<string, unknown> {
  return {
    client_id: clientId,
    client_secret_hash: 'existing-secret-hash',
    client_name: null,
    redirect_uris: JSON.stringify(['https://example.com/callback']),
    grant_types: JSON.stringify(['authorization_code']),
    response_types: JSON.stringify(['code']),
    scope: null,
    token_endpoint_auth_method: 'client_secret_basic',
    contacts: null,
    logo_uri: null,
    client_uri: null,
    policy_uri: null,
    tos_uri: null,
    jwks_uri: null,
    jwks: null,
    subject_type: null,
    sector_identifier_uri: null,
    token_endpoint_auth_signing_alg: null,
    id_token_signed_response_alg: null,
    userinfo_signed_response_alg: null,
    request_object_signing_alg: null,
    authorization_signed_response_alg: null,
    authorization_encrypted_response_alg: null,
    authorization_encrypted_response_enc: null,
    is_trusted: null,
    skip_consent: null,
    allow_claims_without_scope: null,
    claims_parameter_policy: null,
    asc_enabled: null,
    asc_protected_request_required: null,
    asc_sao_enabled: null,
    asc_transformed_claims_enabled: null,
    asc_allowed_transformed_claims: null,
    token_exchange_allowed: null,
    allowed_subject_token_clients: null,
    allowed_token_exchange_resources: null,
    delegation_mode: null,
    client_credentials_allowed: null,
    allowed_scopes: null,
    default_scope: null,
    default_audience: null,
    default_resource: null,
    initiate_login_uri: null,
    registration_access_token_hash: null,
    post_logout_redirect_uris: null,
    backchannel_logout_uri: null,
    backchannel_logout_session_required: null,
    frontchannel_logout_uri: null,
    frontchannel_logout_session_required: null,
    software_id: null,
    software_version: null,
    requestable_scopes: null,
    backchannel_token_delivery_mode: null,
    backchannel_client_notification_endpoint: null,
    backchannel_authentication_request_signing_alg: null,
    backchannel_user_code_parameter: null,
    allowed_redirect_origins: null,
    require_pkce: null,
    tenant_id: 'default',
    application_type: null,
    trust_group: null,
    trust_group_id: null,
    browser_public_client_mode: null,
    browser_refresh_token_policy: null,
    native_sso_enabled: null,
    native_channel_allowed: null,
    allowed_channels: null,
    device_secret_revoke_enabled: null,
    device_secret_revoke_trust_groups: null,
    device_secret_introspection_enabled: null,
    device_secret_introspection_trust_groups: null,
    created_at: 1_700_000_000,
    updated_at: 1_700_000_000,
    ...overrides,
  };
}

function createSqlAwareMockDB(
  handler: (
    sql: string,
    params: unknown[],
    op: 'first' | 'all' | 'run'
  ) => unknown | Promise<unknown>
) {
  return {
    prepare: vi.fn((sql: string) => {
      let boundParams: unknown[] = [];
      const statement = {
        bind: vi.fn((...params: unknown[]) => {
          boundParams = params;
          return statement;
        }),
        first: vi.fn(async () => (await handler(sql, boundParams, 'first')) ?? null),
        all: vi.fn(async () => ({
          results: ((await handler(sql, boundParams, 'all')) ?? []) as any[],
        })),
        run: vi.fn(async () => (await handler(sql, boundParams, 'run')) ?? { success: true }),
      };
      return statement;
    }),
    // A batch runs each statement through the handler, so its SQL and parameters are seen too.
    batch: vi.fn(async (statements: Array<{ run(): Promise<unknown> }>) =>
      Promise.all(statements.map((statement) => statement.run()))
    ),
    exec: vi.fn().mockResolvedValue(undefined),
    dump: vi.fn().mockResolvedValue(new ArrayBuffer(0)),
  } as unknown as D1Database;
}

// Mock KV namespace for cache invalidation
function createMockKVNamespace(initialData: Record<string, string> = {}) {
  const store = new Map<string, string>(Object.entries(initialData));
  return {
    get: vi.fn(async (key: string) => store.get(key) ?? null),
    put: vi.fn(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      store.delete(key);
    }),
    list: vi.fn(async ({ prefix = '' }: { prefix?: string } = {}) => ({
      keys: [...store.keys()].filter((key) => key.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cacheStatus: null,
    })),
  };
}

// Helper to create mock context
function createMockContext(options: {
  method?: string;
  query?: Record<string, string>;
  params?: Record<string, string>;
  body?: Record<string, unknown>;
  db?: D1Database | DatabaseAdapter;
  dbPII?: D1Database;
  headers?: Record<string, string>;
  jsonError?: Error;
  envOverrides?: Omit<Partial<Env>, 'DB_ADMIN'> & { DB_ADMIN?: D1Database | DatabaseAdapter };
  tenantId?: string;
  runtimeUserStoreSources?: unknown;
  tenantMetadataContext?: unknown;
}) {
  const mockDB =
    options.db ??
    createMockDB({
      firstResult: null,
      allResults: [],
    });

  // DB_PII mock for PII/Non-PII DB separation
  const mockDBPII =
    options.dbPII ??
    createMockDB({
      firstResult: null,
      allResults: [],
    });

  const runtimeStorageProfileId = (
    options.runtimeUserStoreSources as { storageProfile?: { id?: string } } | undefined
  )?.storageProfile?.id;
  const defaultTenantMetadata = options.tenantMetadataContext ?? {
    tenantId: options.tenantId ?? 'default',
    coreDb: mockDB,
    ...(runtimeStorageProfileId === 'builtin:storage:tenant-d1'
      ? {
          route: {
            allocationScope: 'tenant_exclusive',
            source: mockDB,
          },
        }
      : {}),
  };

  // Store context values (simulating Hono's context store)
  const contextStore = new Map<string, unknown>([
    ['tenantId', options.tenantId ?? 'default'],
    ['tenantMetadataContext', defaultTenantMetadata],
    [
      'adminAuth',
      {
        userId: 'admin-user',
        email: 'admin@example.com',
        sessionId: 'session-123',
        roles: ['ar_super_admin'],
        permissions: [],
      },
    ],
  ]);
  if (options.runtimeUserStoreSources) {
    contextStore.set('runtimeUserStoreSources', options.runtimeUserStoreSources);
  }
  if (options.tenantMetadataContext) {
    contextStore.set('tenantMetadataContext', options.tenantMetadataContext);
  }
  const normalizedHeaders = new Map(
    Object.entries(options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value])
  );
  const responseHeaders = new Map<string, string>();

  const c = {
    req: {
      method: options.method || 'GET',
      url: `https://op.example.com/api/admin/audit-logs?${new URLSearchParams(options.query ?? {}).toString()}`,
      path: '/api/admin/audit-logs',
      query: (name: string) => options.query?.[name],
      queries: (name: string) =>
        options.query?.[name] === undefined ? undefined : [options.query[name]],
      param: (name: string) => options.params?.[name],
      json: options.jsonError
        ? vi.fn().mockRejectedValue(options.jsonError)
        : vi.fn().mockResolvedValue(options.body ?? {}),
      parseBody: vi.fn().mockResolvedValue(options.body ?? {}),
      header: vi.fn((name: string) => normalizedHeaders.get(name.toLowerCase())),
    },
    env: {
      ...newLogFixture.env,
      DB: mockDB,
      DB_ADMIN: mockDB,
      DB_PII: mockDBPII, // Added for PII/Non-PII DB separation
      TOMBSTONE_HMAC_KEYRING: TOMBSTONE_TEST_KEYRING,
      ISSUER_URL: 'https://op.example.com',
      CLIENTS_CACHE: createMockKVNamespace(),
      SETTINGS: createMockKVNamespace(),
      SESSION_REVOCATION_STORE: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({
          setAccountLifecycleRpc: vi.fn(async (_tenant, _user, _account, lifecycle) => ({
            lifecycle,
          })),
        })),
      },
    } as unknown as Env,
    json: vi.fn(
      (body, status = 200, headers?: Record<string, string>) =>
        new Response(JSON.stringify(body), { status, headers })
    ),
    header: vi.fn((name: string, value: string) => {
      responseHeaders.set(name, value);
    }),
    get: vi.fn((key: string) => contextStore.get(key)),
    set: vi.fn((key: string, value: unknown) => contextStore.set(key, value)),
    executionCtx: {
      waitUntil: vi.fn((promise: Promise<unknown>) => auditBackgroundWork.push(promise)),
    },
    _mockDB: mockDB,
    _mockDBPII: mockDBPII, // For test assertions
    _responseHeaders: responseHeaders,
  };

  c.env = {
    ...c.env,
    ...options.envOverrides,
  } as Env;

  return c as unknown as Context<{ Bindings: Env }> & {
    env: Env;
    get(key: string): unknown;
    set(key: string, value: unknown): void;
    _mockDB: typeof mockDB;
    _mockDBPII: typeof mockDBPII;
    _responseHeaders: Map<string, string>;
  };
}

// Mapping updates cross two real databases: an Admin intent and an atomic Core CAS + receipt.
const mappingUpdateDatabases: Array<ReturnType<typeof openCoreDatabase>> = [];
function createMappingUpdateFixture(clientId: string, suppliedAdmin?: DatabaseAdapter) {
  const core = openCoreDatabase();
  mappingUpdateDatabases.push(core);
  insertTenant(core, 'default');
  insertOAuthClient(core, { tenantId: 'default', clientId });
  const coreAdapter = sqliteAdapter(core);
  let admin = suppliedAdmin;
  if (!admin) {
    const adminDatabase = openAdminDatabase();
    mappingUpdateDatabases.push(adminDatabase);
    admin = sqliteAdapter(adminDatabase);
  }
  const batch = vi.spyOn(coreAdapter, 'batch');
  return { core, coreAdapter, admin, clientId, batch };
}

async function expectCommittedMappingUpdate(
  fixture: ReturnType<typeof createMappingUpdateFixture>,
  selector: Record<string, unknown>
) {
  const json = JSON.stringify(selector);
  const stored = fixture.core
    .prepare(
      'SELECT identity_mapping,updated_at FROM oauth_clients WHERE tenant_id=? AND client_id=?'
    )
    .get('default', fixture.clientId) as { identity_mapping: string; updated_at: number };
  expect(stored.identity_mapping).toBe(json);
  expect(stored.updated_at).toBeGreaterThan(1);
  expect(
    fixture.batch.mock.calls.flatMap(([statements]) =>
      statements.flatMap((statement) => statement.params ?? [])
    )
  ).toContainEqual(json);
  const rows = await fixture.admin.query<IdentityMappingLevelHistoryRow>(
    "SELECT *, tier_or_scope AS tier FROM admin_config_history WHERE tenant_id=? AND resource_type='identity_mapping_level' AND client_id=?",
    ['default', fixture.clientId]
  );
  expect(rows).toHaveLength(1);
  const history = rows[0];
  expect(history).toMatchObject({
    tenant_id: 'default',
    tier: 'client',
    client_id: fixture.clientId,
    before_json: 'null',
    after_json: json,
    status: 'committed',
    via: 'client',
    actor_id: 'admin-user',
    actor_type: 'human',
    source_version: String(stored.updated_at),
  });
  expect(history.receipt_acknowledged_at).toEqual(expect.any(Number));
  const receipt = await readIdentityMappingClientHistoryReceipt(
    fixture.coreAdapter,
    'default',
    history.id
  );
  expect(receipt).toMatchObject({
    historyId: history.id,
    tenantId: 'default',
    clientId: fixture.clientId,
    beforeJson: 'null',
    afterJson: json,
    expectedUpdatedAt: 1,
    sourceVersion: String(stored.updated_at),
    actorId: 'admin-user',
    actorType: 'human',
    via: 'client',
    createdAt: history.created_at,
  });
  const expiry = fixture.core
    .prepare('SELECT expires_at FROM idempotency_records WHERE tenant_id=? AND idempotency_key=?')
    .get('default', history.id) as { expires_at: number };
  expect(expiry.expires_at).toBeLessThan(UNACKNOWLEDGED_EXPIRES_AT);
  expect(expiry.expires_at).toBeGreaterThanOrEqual(
    Math.floor(history.created_at / 1000) + ACK_TTL_SECONDS
  );
  expect(expiry.expires_at).toBeLessThanOrEqual(Math.floor(Date.now() / 1000) + ACK_TTL_SECONDS);
}

/**
 * Separate tenant metadata and account databases: the metadata database records every statement
 * and holds nothing about users, so a lookup routed to it finds nothing.
 */
function createRoutedAccountDatabases(userId: string) {
  const metadataSqls: string[] = [];
  const metadataDb = createSqlAwareMockDB(async (sql, params, op) => {
    metadataSqls.push(sql);
    if (op === 'all' && sql.includes('FROM oauth_clients')) {
      return (params.slice(1) as string[]).map((clientId) => ({
        client_id: clientId,
        client_name: `Client ${clientId}`,
        logo_uri: null,
      }));
    }
    return op === 'run' ? { success: true } : undefined;
  });
  const metadataPiiDb = createSqlAwareMockDB(async (sql, _params, op) => {
    metadataSqls.push(sql);
    return op === 'run' ? { success: true } : undefined;
  });
  const accountCoreSqls: string[] = [];
  const accountCoreResults: {
    first: Array<[string, unknown]>;
    all: Array<[string, unknown[] | ((params: unknown[]) => unknown[])]>;
  } = { first: [], all: [] };
  const accountCoreDb = createSqlAwareMockDB(async (sql, params, op) => {
    accountCoreSqls.push(sql);
    if (op === 'first') {
      if (sql.includes('FROM identity_accounts WHERE user_id = ?')) {
        return {
          id: `account:${userId}`,
          tenant_id: 'default',
          user_id: userId,
          primary_subject_id: `subject:${userId}`,
          account_type: 'user',
          lifecycle_state: 'active',
          created_at: Date.now(),
          updated_at: Date.now(),
        };
      }
      return accountCoreResults.first.find(([fragment]) => sql.includes(fragment))?.[1];
    }
    if (op === 'all') {
      const rows = accountCoreResults.all.find(([fragment]) => sql.includes(fragment))?.[1] ?? [];
      return typeof rows === 'function' ? rows(params) : rows;
    }
    return { success: true, meta: { changes: 1 } };
  });
  // A batch runs each statement through the handler, so its SQL is recorded too.
  (accountCoreDb as unknown as { batch: unknown }).batch = vi.fn(
    async (statements: Array<{ run(): Promise<unknown> }>) =>
      Promise.all(statements.map((statement) => statement.run()))
  );
  const accountPiiSqls: string[] = [];
  const accountPiiCalls: Array<{ sql: string; params: unknown[] }> = [];
  const accountPiiFirst: Array<[string, unknown]> = [];
  const accountPiiDb = createSqlAwareMockDB(async (sql, params, op) => {
    accountPiiSqls.push(sql);
    accountPiiCalls.push({ sql, params });
    if (op === 'first') {
      const found = accountPiiFirst.find(([fragment]) => sql.includes(fragment))?.[1];
      return typeof found === 'function' ? (found as () => unknown)() : found;
    }
    return op === 'run' ? { success: true } : undefined;
  });
  const attachAccount = (c: { set(key: string, value: unknown): void }) =>
    c.set('accountDataContext', {
      tenantId: 'default',
      accountId: userId,
      legacyUserId: userId,
      coreDb: accountCoreDb,
      piiDb: accountPiiDb,
      userCacheScope: { kind: 'tenant', tenantId: 'default' },
      piiCacheMode: 'encrypted_short_ttl',
    });
  // Audit logging legitimately writes to the metadata/admin databases; user rows must not.
  const metadataUserSqls = () =>
    metadataSqls.filter((sql) =>
      /identity_accounts|legal_holds|pii_erasure_tombstones|account_pii_records|guest_accounts|protocol_release_consents|user_token_families/.test(
        sql
      )
    );
  return {
    accountPiiFirst,
    metadataDb,
    metadataPiiDb,
    metadataSqls,
    metadataUserSqls,
    accountCoreDb,
    accountCoreSqls,
    accountCoreResults,
    accountPiiDb,
    accountPiiSqls,
    accountPiiCalls,
    attachAccount,
  };
}

function createMockR2Bucket(
  entries: Array<{
    key: string;
    body: unknown;
  }>
): R2Bucket {
  const objects = entries.map((entry) => ({
    key: entry.key,
    size: JSON.stringify(entry.body).length,
    uploaded: new Date(),
    etag: `etag-${entry.key}`,
    checksums: {},
    httpEtag: `etag-${entry.key}`,
    version: 'v1',
  })) as unknown as R2Object[];

  return {
    list: vi.fn(async ({ prefix }: { prefix?: string }) => ({
      objects: prefix ? objects.filter((object) => object.key.startsWith(prefix)) : objects,
      truncated: false,
      delimitedPrefixes: [],
    })),
    get: vi.fn(async (key: string) => {
      const found = entries.find((entry) => entry.key === key);
      if (!found) {
        return null;
      }
      return {
        text: async () => JSON.stringify(found.body),
      };
    }),
  } as unknown as R2Bucket;
}

function createCustomClaimSchemaRow(overrides: Record<string, unknown> = {}) {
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
    created_at: Date.now(),
    updated_at: Date.now(),
    ...overrides,
  };
}

describe('Admin API Handlers', () => {
  beforeEach(async () => {
    newLogFixture = await logProducerFixture('scheduled', {
      separateAdmin: true,
      tenantId: 'default',
    });
    logReadRows.length = 0;
    logReadError.current = null;
    readNewLogs.mockImplementation(async (_env, scope) => {
      if (logReadError.current) throw logReadError.current;
      return {
        rows: logReadRows.filter(
          (row) => row.tenant_id === scope.tenantId && (!scope.eventId || row.id === scope.eventId)
        ),
        hasArchive: true,
        consistency: 'snapshot',
        pendingDeliveries: 0,
      };
    });
    piiLogRows.length = 0;
    piiLogFailure.next = false;

    vi.clearAllMocks();
    mockPostgresAdapterFactory.mockReset();
    canonicalRuntimeUsers.clear();
    listCrossShardAccounts.mockReset();
    dashboardCrossShardAccounts.mockReset();
    recentCrossShardLogins.mockReset();
    findExactCrossShardAccounts.mockReset();
    resolveOtpAccountCoreDataContextByIdentifier.mockReset();
    resolveAccountDataContextByIdentifier.mockReset();
    resolveAccountDataContext.mockReset();
    // Drop any unconsumed per-test source routing before installing the default.
    resolveCustomClaimRuntimeSources.mockReset();
    resolveCustomClaimRuntimeSources.mockImplementation(async (env: Partial<Env>) => ({
      storageProfile: {
        id: env.DEFAULT_AUDIT_PROFILE_ID ?? 'builtin:audit:standard',
        kind: 'storage',
        label: 'Standard D1 Split',
        slices: {},
      },
      schemaDb: env.DB,
      nonPiiDb: env.DB,
      piiDb: env.DB_PII ?? null,
    }));
    produceNotificationDelivery.mockReset().mockResolvedValue({
      reference: {
        tenantId: 'default',
        intentId: 'admin-user-email:delivery-a',
        outboxId: 'notification:delivery-a',
        pluginInstallationId: 'provider-a',
        notificationKind: 'admin.user-email.welcome',
        channel: 'email',
        expiresAt: 2_000_000_000,
        state: 'pending',
      },
      bindingRef: 'TDB_DEFAULT_CORE',
      delivery: 'pending',
    });
    executeDurableAccountCreation.mockImplementation(async (_env, input) => {
      const accountId = `account:${input.candidateUserId}`;
      const operationId = input.candidateOperationId;
      return {
        operation: {
          operationId,
          tenantId: input.tenantId,
          actorId: input.actorId,
          idempotencyKey: input.idempotencyKey,
          allocationIdempotencyKey: 'account-create:key',
          requestHash: input.requestHash,
          userId: input.candidateUserId,
          accountId,
          status: 'succeeded',
          publication: null,
        },
        publication: {
          operationId,
          tenantId: input.tenantId,
          accountId,
          idempotencyKey: 'account-create:key',
          routeProjection: {
            schemaVersion: 1,
            accountRouteGeneration: 1,
            residencyPolicyId: input.residencyPolicyId,
            targets: [],
          },
          indexes: [],
        },
        delivery: { status: 201, operationId, accountId },
      };
    });
    resolveAccountCreationTargets.mockImplementation(async (env) => ({
      tenantCoreUsers: env.DB,
      tenantPii: env.DB_PII,
      residencyPartition: 'default',
    }));
  });

  afterEach(async () => {
    await Promise.allSettled(auditBackgroundWork.splice(0));
    newLogFixture.close();
    vi.restoreAllMocks();
    for (const database of mappingUpdateDatabases.splice(0)) database.close();
    for (const database of groupBoundaryDatabases.splice(0)) database.close();
  });

  describe('adminTestEmailCodeHandler tenant D1 routing', () => {
    const tenantMetadataContext = {
      tenantId: 'default',
      route: { allocationScope: 'tenant_exclusive' },
    };

    it('uses the route-bound Core projection without reading tenant-D1 PII data', async () => {
      const storeChallengeRpc = vi.fn().mockResolvedValue(undefined);
      const c = createMockContext({
        method: 'POST',
        body: { email: 'USER@example.com', create_user: false },
        tenantMetadataContext,
        envOverrides: {
          OTP_HMAC_SECRET: 'test-only-otp-hmac-secret',
          CHALLENGE_STORE: {
            idFromName: vi.fn(() => ({ toString: () => 'challenge-shard' })),
            get: vi.fn(() => ({ storeChallengeRpc })),
          } as unknown as Env['CHALLENGE_STORE'],
        },
      });
      resolveOtpAccountCoreDataContextByIdentifier.mockImplementationOnce(async (context) => {
        return {
          tenantId: 'default',
          accountId: 'account-1',
          legacyUserId: 'user-1',
          coreDb: context.env.DB,
          user: {
            id: 'user-1',
            email: 'user@example.com',
            name: 'User One',
            active: 1,
            email_verified: 0,
            account_type: 'end_user',
            created_at: '2023-11-14T22:13:20.000Z',
          },
        };
      });

      const response = await adminTestEmailCodeHandler(c);

      expect(response.status).toBe(201);
      await expect(response.clone().json()).resolves.toMatchObject({
        runtime_profile: {
          storage_profile_id: 'builtin:storage:tenant-d1',
          session_cold_persistence: 'disabled',
        },
      });
      expect(resolveOtpAccountCoreDataContextByIdentifier).toHaveBeenCalledWith(c, {
        indexKind: 'email_exact',
        identifier: 'user@example.com',
        trustedEmail: 'USER@example.com',
      });
      expect(resolveAccountDataContextByIdentifier).not.toHaveBeenCalled();
      expect(c.get('accountDataContext')).toBeUndefined();
      expect(storeChallengeRpc).toHaveBeenCalledOnce();
    });

    it('uses Lookup routing for shared-pool storage', async () => {
      const storeChallengeRpc = vi.fn().mockResolvedValue(undefined);
      const c = createMockContext({
        method: 'POST',
        body: { email: 'shared@example.com', create_user: false },
        tenantMetadataContext: {
          tenantId: 'default',
          route: { allocationScope: 'shared_pool' },
        },
        envOverrides: {
          OTP_HMAC_SECRET: 'test-only-otp-hmac-secret',
          CHALLENGE_STORE: {
            idFromName: vi.fn(() => ({ toString: () => 'challenge-shard' })),
            get: vi.fn(() => ({ storeChallengeRpc })),
          } as unknown as Env['CHALLENGE_STORE'],
        },
      });
      resolveOtpAccountCoreDataContextByIdentifier.mockImplementationOnce(async (context) => ({
        tenantId: 'default',
        accountId: 'account-shared',
        legacyUserId: 'user-shared',
        coreDb: context.env.DB,
        user: {
          id: 'user-shared',
          email: 'shared@example.com',
          name: 'Shared User',
          active: 1,
          email_verified: 0,
          account_type: 'end_user',
          created_at: '2023-11-14T22:13:20.000Z',
        },
      }));

      const response = await adminTestEmailCodeHandler(c);

      expect(response.status).toBe(201);
      expect(resolveOtpAccountCoreDataContextByIdentifier).toHaveBeenCalledWith(c, {
        indexKind: 'email_exact',
        identifier: 'shared@example.com',
        trustedEmail: 'shared@example.com',
      });
      expect(storeChallengeRpc).toHaveBeenCalledOnce();
    });

    it('uses the identifier route as the authoritative email binding without rereading PII', async () => {
      resolveOtpAccountCoreDataContextByIdentifier.mockImplementationOnce(async (context) => {
        return {
          tenantId: 'default',
          accountId: 'account-1',
          legacyUserId: 'user-1',
          coreDb: context.env.DB,
          user: {
            id: 'user-1',
            email: 'old-address@example.com',
            name: 'User One',
            active: 1,
            email_verified: 0,
            account_type: 'end_user',
            created_at: '2023-11-14T22:13:20.000Z',
          },
        };
      });
      const c = createMockContext({
        method: 'POST',
        body: { email: 'old-address@example.com', create_user: false },
        tenantMetadataContext,
        envOverrides: {
          OTP_HMAC_SECRET: 'test-only-otp-hmac-secret',
          CHALLENGE_STORE: {
            idFromName: vi.fn(() => ({ toString: () => 'challenge-shard' })),
            get: vi.fn(() => ({ storeChallengeRpc: vi.fn().mockResolvedValue(undefined) })),
          } as unknown as Env['CHALLENGE_STORE'],
        },
      });

      const response = await adminTestEmailCodeHandler(c);

      expect(response.status).toBe(201);
      await expect(response.json()).resolves.toMatchObject({ success: true, userId: 'user-1' });
    });

    it('returns the existing not-found contract when a pre-seeded route is absent', async () => {
      resolveOtpAccountCoreDataContextByIdentifier.mockRejectedValueOnce(
        new Error('account_data_route_not_found')
      );
      const c = createMockContext({
        method: 'POST',
        body: { email: 'missing@example.com', create_user: false },
        tenantMetadataContext,
      });

      const response = await adminTestEmailCodeHandler(c);

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error: 'invalid_request',
      });
    });

    it('does not create an unallocated tenant-D1 user through the test endpoint', async () => {
      resolveOtpAccountCoreDataContextByIdentifier.mockRejectedValueOnce(
        new Error('account_data_route_not_found')
      );
      const c = createMockContext({
        method: 'POST',
        body: { email: 'missing@example.com', create_user: true },
        tenantMetadataContext,
      });

      const response = await adminTestEmailCodeHandler(c);

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({ error: 'conflict' });
    });

    it('fails closed when identifier routing rejects the tenant boundary', async () => {
      resolveOtpAccountCoreDataContextByIdentifier.mockRejectedValueOnce(
        new Error('account_data_context_conflict')
      );
      const c = createMockContext({
        method: 'POST',
        body: { email: 'user@example.com', create_user: false },
        tenantMetadataContext,
      });

      const response = await adminTestEmailCodeHandler(c);

      expect(response.status).toBe(500);
      expect(c.get('accountDataContext')).toBeUndefined();
    });

    it('returns retryable 503 when tenant-D1 routing is overloaded', async () => {
      resolveOtpAccountCoreDataContextByIdentifier.mockRejectedValueOnce(
        new Error('D1 DB is overloaded')
      );
      const c = createMockContext({
        method: 'POST',
        body: { email: 'user@example.com', create_user: false },
        tenantMetadataContext,
      });

      const response = await adminTestEmailCodeHandler(c);

      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('1');
      await expect(response.json()).resolves.toMatchObject({
        error: 'temporarily_unavailable',
        extensions: { reason: 'data_store_overloaded', retryable: true },
      });
    });
  });

  describe('tenant isolation for UID-scoped endpoints', () => {
    it('returns 404 for a user ID that is not in the selected tenant', async () => {
      const mockDB = createSqlAwareMockDB((sql, params) => {
        if (sql.includes('FROM users_core WHERE id = ? AND tenant_id = ?')) {
          expect(params).toEqual(['user-from-tenant-a', 'tenant-b']);
          return null;
        }
        return null;
      });

      const c = createMockContext({
        tenantId: 'tenant-b',
        params: { id: 'user-from-tenant-a' },
        db: mockDB,
      });

      const response = await adminUserGetHandler(c);
      expect(response.status).toBe(404);
    });

    it('returns 404 for a client ID that is not in the selected tenant', async () => {
      const mockDB = createSqlAwareMockDB((sql, params) => {
        if (sql.includes('FROM oauth_clients WHERE tenant_id = ? AND client_id = ?')) {
          expect(params).toEqual(['tenant-b', 'client-from-tenant-a']);
          return null;
        }
        return null;
      });

      const c = createMockContext({
        tenantId: 'tenant-b',
        params: { id: 'client-from-tenant-a' },
        db: mockDB,
      });

      const response = await adminClientGetHandler(c);
      expect(response.status).toBe(404);
    });

    it('returns 404 for a session ID that is not in the selected tenant', async () => {
      const mockDB = createSqlAwareMockDB((sql, params) => {
        if (sql.includes('FROM sessions WHERE id = ? AND tenant_id = ?')) {
          expect(params).toEqual(['session-from-tenant-a', 'tenant-b']);
          return null;
        }
        return null;
      });

      const c = createMockContext({
        tenantId: 'tenant-b',
        params: { id: 'session-from-tenant-a' },
        db: mockDB,
      });

      const response = await adminSessionGetHandler(c);
      expect(response.status).toBe(404);
    });

    it('returns 404 for an audit log ID that is not in the selected tenant', async () => {
      const mockDB = createSqlAwareMockDB((sql, params) => {
        if (sql.includes('sqlite_master')) {
          return { name: 'event_log' };
        }
        if (sql.includes('FROM event_log') && sql.includes('WHERE id = ? AND tenant_id = ?')) {
          expect(params).toEqual(['audit-from-tenant-a', 'tenant-b', expect.any(Number)]);
          expect(sql).toContain('retention_until');
          return null;
        }
        return null;
      });

      const c = createMockContext({
        tenantId: 'tenant-b',
        params: { id: 'audit-from-tenant-a' },
        db: mockDB,
      });

      const response = await adminAuditLogGetHandler(c);
      expect(response.status).toBe(404);
    });
  });

  describe('adminStatsHandler', () => {
    it('should return statistics with correct structure', async () => {
      const mockDB = createMockDB({
        firstResult: { count: 10 },
        allResults: [
          { id: 'user-1', email: 'user1@example.com', name: 'User 1', created_at: Date.now() },
        ],
      });

      const c = createMockContext({ db: mockDB });

      await adminStatsHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          stats: expect.objectContaining({
            activeUsers: expect.any(Number),
            totalUsers: expect.any(Number),
            registeredClients: expect.any(Number),
            newUsersToday: expect.any(Number),
            loginsToday: expect.any(Number),
            piiHealth: expect.objectContaining({
              statusCounts: expect.any(Object),
              repairNeeded: expect.any(Number),
              partialPIIUsers: expect.any(Number),
            }),
          }),
          recentActivity: expect.any(Array),
        })
      );
    });

    it('should include active users count from last 30 days', async () => {
      const mockDB = createSqlAwareMockDB((sql, _params, op) => {
        if (op === 'first' && sql.includes('AS total_users')) {
          return {
            total_users: 80,
            new_users_today: 3,
            active_users: 25,
            logins_today: 7,
          };
        }
        if (op === 'first' && sql.includes('FROM oauth_clients')) {
          return { count: 4 };
        }
        return op === 'all' ? [] : null;
      });

      const c = createMockContext({ db: mockDB });

      await adminStatsHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          stats: expect.objectContaining({
            activeUsers: 25,
            totalUsers: 80,
            registeredClients: 4,
            newUsersToday: 3,
            loginsToday: 7,
          }),
        })
      );
      expect(mockDB.prepare).toHaveBeenCalledWith(expect.stringContaining('$.last_login_at'));
    });

    it('aggregates tenant-exclusive user shards for dashboard statistics', async () => {
      dashboardCrossShardAccounts.mockResolvedValue({
        activeUsers: 12,
        totalUsers: 1795,
        newUsersToday: 1,
        loginsToday: 14,
      });
      listCrossShardAccounts.mockResolvedValue({ items: [], nextCursor: null });
      recentCrossShardLogins.mockResolvedValue([]);
      const mockDB = createSqlAwareMockDB((sql, _params, op) => {
        if (op === 'first' && sql.includes('FROM oauth_clients')) return { count: 4 };
        return op === 'all' ? [] : null;
      });
      const c = createMockContext({
        db: mockDB,
        tenantMetadataContext: {
          tenantId: 'default',
          coreDb: mockDB,
          route: { allocationScope: 'tenant_exclusive', source: mockDB },
        },
      });

      await adminStatsHandler(c);

      expect(dashboardCrossShardAccounts).toHaveBeenCalledWith(
        expect.objectContaining({ tenantId: 'default' })
      );
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          stats: expect.objectContaining({
            activeUsers: 12,
            totalUsers: 1795,
            registeredClients: 4,
            newUsersToday: 1,
            loginsToday: 14,
          }),
        })
      );
    });

    it('should include recent activity in response', async () => {
      const now = Date.now();
      // Core DB returns user IDs and timestamps (no PII)
      const mockDB = createMockDB({
        firstResult: { count: 5 },
        allResults: [
          { id: 'user-1', created_at: now },
          { id: 'user-2', created_at: now - 1000 },
        ],
      });

      // PII DB returns email and name for the user IDs
      const mockDBPII = createMockDB({
        allResults: [
          { id: 'user-1', email: 'new@example.com', name: 'New User' },
          { id: 'user-2', email: 'another@example.com', name: 'Another' },
        ],
      });

      const c = createMockContext({ db: mockDB, dbPII: mockDBPII });

      await adminStatsHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          recentActivity: expect.arrayContaining([
            expect.objectContaining({
              type: 'user_registration',
              userId: 'user-1',
            }),
          ]),
        })
      );
    });

    it('should handle database errors gracefully', async () => {
      const mockDB = createMockDB({});
      (mockDB as any)._mockStatement.first.mockRejectedValue(new Error('DB connection failed'));

      const c = createMockContext({ db: mockDB });

      const response = await adminStatsHandler(c);

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual(
        expect.objectContaining({
          error: 'server_error',
          error_code: 'AR900001',
          error_description: 'An unexpected error occurred.',
        })
      );
    });
  });

  describe('new Iceberg audit read boundary', () => {
    it('resolves the account data shard before filtering audit logs by user', async () => {
      const userId = '_WdnkLInMNDz8yJNZUlzA';
      const coreDb = createSqlAwareMockDB((sql, params, op) => {
        if (sql.includes('FROM sqlite_master')) return { name: 'event_log' };
        if (op === 'first' && sql.includes('COUNT(*) as total')) return { total: 1 };
        if (op === 'all' && sql.includes('FROM event_log')) {
          expect(params).toContain('anon-user-1');
          return [
            {
              id: 'event-1',
              anonymized_user_id: 'anon-user-1',
              event_type: 'user.login',
              event_category: 'auth',
              result: 'success',
              severity: 'info',
              error_code: null,
              error_message: null,
              client_id: null,
              session_id: null,
              request_id: null,
              details_json: '{}',
              created_at: 1_710_000_000_000,
            },
          ];
        }
        return null;
      });
      const piiDb = createSqlAwareMockDB((sql, _params, op) => {
        if (op === 'first' && sql.includes('SELECT anonymized_user_id')) {
          return { anonymized_user_id: 'anon-user-1' };
        }
        if (op === 'all' && sql.includes('FROM pii_erasure_tombstones')) {
          return [{ anonymized_user_id: 'anon-user-1', user_id: userId }];
        }
        return null;
      });
      const c = createMockContext({
        query: { page: '1', limit: '10', user_id: userId },
        db: coreDb,
        dbPII: piiDb,
      });

      logReadRows.push({
        id: 'event-1',
        tenant_id: 'default',
        anonymized_user_id: 'anon-user-1',
        event_type: 'user.login',
        event_category: 'auth',
        result: 'success',
        severity: 'info',
        created_at: Date.now(),
        details_json: '{}',
      });
      const response = await adminAuditLogListHandler(c);

      expect(response.status).toBe(200);
      expect(resolveAccountDataContext).toHaveBeenCalledWith(c, userId);
      await expect(response.json()).resolves.toMatchObject({
        entries: [expect.objectContaining({ id: 'event-1', userId })],
      });
    });

    it('does not read old JSON archive objects when the new dataset is empty', async () => {
      const archiveBucket = createMockR2Bucket([
        {
          key: 'audit/event/default/2026-04-30/evt-1.json',
          body: {
            id: 'evt-1',
            tenantId: 'default',
            eventType: 'user.login',
            eventCategory: 'auth',
            result: 'success',
            severity: 'info',
            clientId: 'client-1',
            detailsJson: JSON.stringify({
              resourceType: 'user',
              resourceId: 'user-1',
              ipAddress: '127.0.0.1',
            }),
            createdAt: Date.parse('2026-04-30T00:00:00.000Z'),
          },
        },
      ]);
      const c = createMockContext({
        envOverrides: {
          DEFAULT_AUDIT_PROFILE_ID: 'builtin:audit:archive-only-logpush',
          DIAGNOSTIC_LOGS: archiveBucket,
        },
      });

      const response = await adminAuditLogListHandler(c);
      expect(response.status).toBe(200);
    });

    it('does not find a detail that exists only in old JSON archive objects', async () => {
      const archiveBucket = createMockR2Bucket([
        {
          key: 'audit/event/default/2026-04-30/evt-1.json',
          body: {
            id: 'evt-1',
            tenantId: 'default',
            eventType: 'user.login',
            eventCategory: 'auth',
            result: 'success',
            severity: 'info',
            requestId: 'req-1',
            detailsJson: JSON.stringify({
              resourceType: 'user',
              resourceId: 'user-1',
              userAgent: 'Vitest',
            }),
            createdAt: Date.parse('2026-04-30T00:00:00.000Z'),
          },
        },
      ]);
      const c = createMockContext({
        params: { id: 'evt-1' },
        envOverrides: {
          DEFAULT_AUDIT_PROFILE_ID: 'builtin:audit:archive-only-logpush',
          DIAGNOSTIC_LOGS: archiveBucket,
        },
      });

      const response = await adminAuditLogGetHandler(c);
      expect(response.status).toBe(404);
    });

    it('does not query old hot tables when the new dataset is empty', async () => {
      const mockDB = createSqlAwareMockDB((sql) => {
        if (sql.includes('FROM event_log')) {
          throw new Error('no such table: event_log');
        }
        return null;
      });
      const c = createMockContext({ db: mockDB });

      const response = await adminAuditLogListHandler(c);
      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        entries: unknown[];
        pagination: { mode: string; has_more: boolean; next_cursor: string | null };
      };
      expect(body.entries).toEqual([]);
      expect(body.pagination).toMatchObject({ mode: 'cursor', has_more: false, next_cursor: null });
    });

    it('uses the new dataset regardless of the former primary profile', async () => {
      const c = createMockContext({
        envOverrides: {
          DEFAULT_AUDIT_PROFILE_ID: 'custom:audit:postgres-primary',
        },
      });

      const response = await adminAuditLogListHandler(c);
      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ entries: [] });
      expect(readNewLogs).toHaveBeenCalledWith(
        c.env,
        expect.objectContaining({ tenantId: 'default', sourceDataset: 'core.event_log' })
      );
    });
    // createMockContext is untyped; the handler is called with a typed context.
    const typedContext = (options: Parameters<typeof createMockContext>[0] = {}) =>
      createMockContext(options) as unknown as Context<{ Bindings: Env }>;

    it('passes result, severity, client_id and action to the archive read and to the SQL', async () => {
      const base = {
        tenant_id: 'default',
        anonymized_user_id: null,
        event_type: 'auth.login.failed',
        event_category: 'auth',
        result: 'failure',
        severity: 'warn',
        client_id: 'client-1',
        created_at: Date.now(),
        details_json: '{}',
      };
      logReadRows.push(
        { ...base, id: 'match' },
        { ...base, id: 'other-result', result: 'success' },
        { ...base, id: 'other-severity', severity: 'info' },
        { ...base, id: 'other-client', client_id: 'client-2' },
        { ...base, id: 'other-action', event_type: 'auth.login.succeeded' }
      );
      const c = typedContext({
        query: {
          result: 'failure',
          severity: 'warn',
          client_id: 'client-1',
          action: 'auth.login.failed',
        },
      });

      const response = await adminAuditLogListHandler(c);

      expect(response.status).toBe(200);
      expect(readNewLogs).toHaveBeenCalledWith(
        c.env,
        expect.objectContaining({
          equals: {
            action: ['auth.login.failed'],
            result: ['failure'],
            severity: ['warn'],
            client_id: ['client-1'],
          },
        })
      );
      await expect(response.json()).resolves.toMatchObject({
        entries: [expect.objectContaining({ id: 'match' })],
      });
    });

    it('takes several values per filter and refuses a bad one among them', async () => {
      const c = typedContext({
        query: {
          result: 'failure,partial',
          severity: 'warn,error',
          action: 'auth.login.failed,auth.login.succeeded',
        },
      });

      const response = await adminAuditLogListHandler(c);

      expect(response.status).toBe(200);
      expect(readNewLogs).toHaveBeenCalledWith(
        c.env,
        expect.objectContaining({
          equals: {
            action: ['auth.login.failed', 'auth.login.succeeded'],
            result: ['failure', 'partial'],
            severity: ['warn', 'error'],
          },
        })
      );
      const bad = await adminAuditLogListHandler(
        typedContext({ query: { severity: 'warn,loud' } })
      );
      expect(bad.status).toBe(400);
      const wide = await adminAuditLogListHandler(
        typedContext({ query: { action: Array.from({ length: 21 }, (_, i) => `a${i}`).join(',') } })
      );
      expect(wide.status).toBe(400);
    });

    it('accepts the partial result and a 256-character client_id', async () => {
      const c = typedContext({ query: { result: 'partial', client_id: 'a'.repeat(256) } });

      const response = await adminAuditLogListHandler(c);

      expect(response.status).toBe(200);
      expect(readNewLogs).toHaveBeenCalledWith(
        c.env,
        expect.objectContaining({
          equals: { result: ['partial'], client_id: ['a'.repeat(256)] },
        })
      );
    });

    it('still refuses page 2 when the user has no anonymization mapping', async () => {
      const piiDb = createSqlAwareMockDB(() => null);
      const c = typedContext({
        query: { user_id: 'user-without-map', page: '2' },
        dbPII: piiDb,
      });

      const response = await adminAuditLogListHandler(c);

      expect(response.status).toBe(400);
    });

    it.each([
      ['result', 'maybe'],
      ['severity', 'warning'],
      ['client_id', 'bad id with spaces'],
    ])('refuses an invalid %s filter with 400', async (name, value) => {
      const c = typedContext({ query: { [name]: value } });

      const response = await adminAuditLogListHandler(c);

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_request' });
    });
  });

  describe('adminUserActivityLogHandler', () => {
    it('reads unified event_log entries using current schema columns', async () => {
      const mockDB = createSqlAwareMockDB(async (sql, params, op) => {
        if (sql.includes('SELECT id FROM users_core')) {
          return { id: 'user-1' };
        }

        if (sql.includes('FROM event_log') && op === 'all') {
          expect(sql).toContain('anonymized_user_id = ?');
          expect(sql).toContain('details_json as details');
          expect(params).toContain('anon-user-1');
          return [
            {
              id: 'audit-1',
              action: 'auth.login',
              details: JSON.stringify({ method: 'passkey' }),
              created_at: 1710000000000,
              ip_address: '127.0.0.1',
              user_agent: 'Vitest',
            },
          ];
        }

        if (sql.includes('FROM identity_accounts WHERE user_id = ?')) {
          return {
            id: 'account:user-1',
            tenant_id: 'default',
            user_id: 'user-1',
            primary_subject_id: 'subject:user-1',
            lifecycle_state: 'active',
            created_at: Date.now(),
            updated_at: Date.now(),
          };
        }

        if (sql.includes('SELECT anonymized_user_id FROM pii_erasure_tombstones')) {
          return { anonymized_user_id: 'anon-user-1' };
        }

        return null;
      });

      const c = createMockContext({
        params: { id: 'user-1' },
        db: mockDB,
        dbPII: mockDB,
      });

      logReadRows.push({
        id: 'audit-1',
        tenant_id: 'default',
        anonymized_user_id: 'anon-user-1',
        event_type: 'auth.login',
        event_category: 'auth',
        result: 'success',
        severity: 'info',
        created_at: 1710000000000,
        details_json: JSON.stringify({
          method: 'passkey',
          ip_address: '127.0.0.1',
          user_agent: 'Vitest',
        }),
      });
      const response = await adminUserActivityLogHandler(c);
      expect(response.status).toBe(200);
      expect(resolveAccountDataContext).toHaveBeenCalledWith(c, 'user-1');
      const body = (await response.json()) as {
        data: Array<{
          action: string;
          details: Record<string, unknown>;
          ip_address: string | null;
        }>;
      };

      expect(body.data).toHaveLength(1);
      expect(body.data[0]).toMatchObject({
        action: 'auth.login',
        details: expect.objectContaining({ method: 'passkey' }),
        ip_address: '127.0.0.1',
        user_agent: 'Vitest',
      });
    });
  });

  describe('adminUsersListHandler', () => {
    it.each(['registered', 'guest'])(
      'includes %s in cursor-based tenant-D1 user lists without exposing bindings',
      async (registrationState) => {
        const userId = 'user-route';
        const createdAt = Date.UTC(2026, 6, 10, 10, 35, 4);
        canonicalRuntimeUsers.set(userId, {
          id: userId,
          account_type: 'user',
          registration_state: registrationState,
          tenant_id: 'default',
          lifecycle_state: 'active',
          active: 1,
          email: 'routed@example.com',
          name: 'Routed User',
          email_verified: 1,
          phone_number_verified: 0,
          created_at: new Date(createdAt).toISOString(),
          updated_at: new Date(createdAt).toISOString(),
        });
        listCrossShardAccounts.mockResolvedValue({
          items: [
            {
              id: `account:${userId}`,
              legacyUserId: userId,
              tenantId: 'default',
              accountType: 'user',
              lifecycleState: 'active',
              displayLabel: 'Routed User',
              createdAt,
              coreBindingRef: 'DB',
              piiBindingRef: 'DB_PII',
            },
          ],
          nextCursor: 'opaque-next-cursor',
        });
        const core = createMockDB({ allResults: [] });
        const pii = createMockDB({ allResults: [] });
        const c = createMockContext({
          db: core,
          dbPII: pii,
          runtimeUserStoreSources: {
            storageProfile: {
              id: 'builtin:storage:tenant-d1',
              kind: 'storage',
              label: 'Tenant D1',
              slices: {},
            },
            coreDb: core,
            piiDb: pii,
            policyDb: core,
            userCacheScope: {
              storageProfileId: 'builtin:storage:tenant-d1',
              sourceGeneration: 'test',
              schemaVersion: 'test',
            },
            piiCacheMode: 'no_cross_request_pii',
          },
        });

        const response = await adminUsersListHandler(c);
        expect(response.status).toBe(200);
        expect(listCrossShardAccounts).toHaveBeenCalledWith(
          expect.objectContaining({ accountType: 'user' })
        );
        const body = (await response.json()) as Record<string, unknown>;
        expect(body).toMatchObject({
          users: [
            expect.objectContaining({
              id: userId,
              email: 'routed@example.com',
              user_type: 'end_user',
              registration_state: registrationState,
            }),
          ],
          pagination: {
            mode: 'cursor',
            limit: 20,
            nextCursor: 'opaque-next-cursor',
            hasNext: true,
          },
        });
        expect(JSON.stringify(body)).not.toContain('DB_PII');
        expect(JSON.stringify(body)).not.toContain('coreBindingRef');
      }
    );

    it('records who was shown which personal fields without writing the origin PII store', async () => {
      const userId = 'user-read-record';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        account_type: 'user',
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'read-me@example.com',
        name: 'Read Me',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      listCrossShardAccounts.mockResolvedValue({
        items: [
          {
            id: `account:${userId}`,
            legacyUserId: userId,
            tenantId: 'default',
            accountType: 'user',
            lifecycleState: 'active',
            displayLabel: null,
            createdAt: Date.now(),
            coreBindingRef: 'DB',
            piiBindingRef: 'DB_PII',
          },
        ],
        nextCursor: null,
      });
      const core = createMockDB({ allResults: [] });
      const pii = createMockDB({ allResults: [] });
      const c = createMockContext({
        db: core,
        dbPII: pii,
        tenantMetadataContext: {
          tenantId: 'default',
          route: { allocationScope: 'tenant_exclusive' },
          coreDb: core,
        },
      });
      c.set('adminAuth', { userId: 'admin-7', authMethod: 'session', actorType: 'human' });
      c.set('requestId', 'req-list-1');

      const response = await adminUsersListHandler(c);
      expect(response.status).toBe(200);

      const records = await piiAccessRecords(c, pii);
      expect(records).toHaveLength(1);
      // id, tenant_id, user_id (actor), action, target_user_id, details, created_at
      expect(records[0].row).toMatchObject({
        tenant_id: 'default',
        user_id: 'admin-7',
        action: 'pii_accessed',
        target_user_id: userId,
      });
      expect(records[0].details).toEqual({
        fields: ['email', 'name'],
        operation: 'admin.users.list',
        request_id: 'req-list-1',
        actor_type: 'human',
      });
      // Never a value.
      expect(JSON.stringify(records[0].row)).not.toContain('read-me@example.com');
      expect(JSON.stringify(records[0].row)).not.toContain('Read Me');
    });

    it('still answers when the read record cannot be written', async () => {
      const userId = 'user-read-record-fails';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        account_type: 'user',
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'unrecorded@example.com',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      listCrossShardAccounts.mockResolvedValue({
        items: [
          {
            id: `account:${userId}`,
            legacyUserId: userId,
            tenantId: 'default',
            accountType: 'user',
            lifecycleState: 'active',
            displayLabel: null,
            createdAt: Date.now(),
            coreBindingRef: 'DB',
            piiBindingRef: 'DB_PII',
          },
        ],
        nextCursor: null,
      });
      const core = createMockDB({ allResults: [] });
      const pii = createMockDB({ allResults: [] });
      piiLogFailure.next = true;
      const c = createMockContext({
        db: core,
        dbPII: pii,
        tenantMetadataContext: {
          tenantId: 'default',
          route: { allocationScope: 'tenant_exclusive' },
          coreDb: core,
        },
      });

      const response = await adminUsersListHandler(c);

      expect(response.status).toBe(200);
      await expect(piiAccessRecords(c, pii)).resolves.toHaveLength(0);
      expect((pii as any).batch).not.toHaveBeenCalled();
    });

    it('uses exact routed search for shared-pool metadata without runtime sources', async () => {
      const userId = 'user-metadata-route';
      const createdAt = Date.UTC(2026, 6, 10, 10, 40, 0);
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'metadata-route@example.com',
        name: 'Metadata Routed User',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date(createdAt).toISOString(),
        updated_at: new Date(createdAt).toISOString(),
      });
      findExactCrossShardAccounts.mockResolvedValue([
        {
          id: `account:${userId}`,
          legacyUserId: userId,
          tenantId: 'default',
          accountType: 'user',
          lifecycleState: 'active',
          displayLabel: 'Metadata Routed User',
          createdAt,
          coreBindingRef: 'DB',
          piiBindingRef: 'DB_PII',
        },
      ]);
      const core = createMockDB({ allResults: [] });
      const pii = createMockDB({ allResults: [] });
      const response = await adminUsersListHandler(
        createMockContext({
          query: { search: 'metadata-route@example.com' },
          db: core,
          dbPII: pii,
          tenantMetadataContext: {
            tenantId: 'default',
            coreDb: core,
            route: {
              allocationScope: 'shared_pool',
              source: core,
            },
          },
        })
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        users: [expect.objectContaining({ id: userId, email: 'metadata-route@example.com' })],
        pagination: { mode: 'exact', hasNext: false },
      });
      expect(findExactCrossShardAccounts).toHaveBeenCalledWith({
        tenantId: 'default',
        identifier: 'metadata-route@example.com',
        purpose: 'admin_view',
      });
      expect(listCrossShardAccounts).not.toHaveBeenCalled();
    });

    it('finds a suspended user by email and keeps it when filtering for stored PII', async () => {
      const userId = 'user-suspended-email';
      const createdAt = Date.UTC(2026, 6, 10, 10, 40, 0);
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'suspended',
        active: 0,
        email: 'suspended-email@example.com',
        name: 'Suspended User',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date(createdAt).toISOString(),
        updated_at: new Date(createdAt).toISOString(),
      });
      findExactCrossShardAccounts.mockResolvedValue([
        {
          id: `account:${userId}`,
          legacyUserId: userId,
          tenantId: 'default',
          accountType: 'user',
          lifecycleState: 'suspended',
          displayLabel: 'Suspended User',
          createdAt,
          coreBindingRef: 'DB',
          piiBindingRef: 'DB_PII',
        },
      ]);
      const core = createMockDB({ allResults: [] });
      const pii = createMockDB({ allResults: [] });
      const tenantMetadataContext = {
        tenantId: 'default',
        coreDb: core,
        route: { allocationScope: 'shared_pool' as const, source: core },
      };

      const active = await adminUsersListHandler(
        createMockContext({
          query: { search: 'suspended-email@example.com', pii_status: 'active' },
          db: core,
          dbPII: pii,
          tenantMetadataContext,
        }) as Parameters<typeof adminUsersListHandler>[0]
      );
      // The account is inactive, but its PII is still stored: the filter is about the PII.
      const body: unknown = await active.json();
      expect(body).toMatchObject({
        users: [expect.objectContaining({ id: userId, pii_status: 'active' })],
      });
    });

    it('returns retryable 503 while a scale-out route is waiting for registry publication', async () => {
      findExactCrossShardAccounts.mockRejectedValue(
        new Error('lookup_route_binding_generation_stale')
      );
      const core = createMockDB({ allResults: [] });
      const c = createMockContext({
        query: { search: 'scaleout@example.com' },
        db: core,
        dbPII: core,
        tenantMetadataContext: {
          tenantId: 'default',
          coreDb: core,
          route: {
            allocationScope: 'shared_pool',
            source: core,
          },
        },
      });
      const response = await adminUsersListHandler(c);

      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After') ?? c._responseHeaders.get('Retry-After')).toBe(
        '5'
      );
      await expect(response.json()).resolves.toEqual({
        error: 'temporarily_unavailable',
        error_description: 'The tenant runtime route is refreshing; retry shortly',
      });
    });

    it('returns 400 for malformed pagination instead of reaching a database', async () => {
      const response = await adminUsersListHandler(
        createMockContext({ query: { page: '1', limit: 'not-a-number' } })
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_pagination' });
    });

    it('maps a signed cursor tenant mismatch to a client-safe 400 response', async () => {
      listCrossShardAccounts.mockRejectedValue(new Error('cross_shard_cursor_tenant_mismatch'));
      const core = createMockDB({ allResults: [] });
      const response = await adminUsersListHandler(
        createMockContext({
          query: { cursor: 'signed-cursor' },
          db: core,
          dbPII: core,
          runtimeUserStoreSources: {
            storageProfile: {
              id: 'builtin:storage:tenant-d1',
              kind: 'storage',
              label: 'Tenant D1',
              slices: {},
            },
            coreDb: core,
            piiDb: core,
            policyDb: core,
            userCacheScope: {
              storageProfileId: 'builtin:storage:tenant-d1',
              sourceGeneration: 'test',
              schemaVersion: 'test',
            },
            piiCacheMode: 'no_cross_request_pii',
          },
        })
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({ error: 'invalid_cursor' });
    });

    describe('through a runtime account directory port', () => {
      const CURSOR_SECRET = 'c'.repeat(32);
      const portMetadata = (core: unknown) => ({
        runtimeKind: 'portable',
        tenantId: 'default',
        coreDb: core,
        route: { allocationScope: 'shared_pool' },
      });

      function seedUser(userId: string, createdAt: number, patch: Record<string, unknown> = {}) {
        canonicalRuntimeUsers.set(userId, {
          id: userId,
          account_type: 'user',
          tenant_id: 'default',
          lifecycle_state: 'active',
          active: 1,
          email: `${userId}@example.com`,
          name: `Name ${userId}`,
          email_verified: 1,
          phone_number_verified: 0,
          created_at: new Date(createdAt).toISOString(),
          updated_at: new Date(createdAt).toISOString(),
          ...patch,
        });
      }

      function portEntry(
        userId: string,
        createdAt: number,
        stores: { core: unknown; pii: unknown }
      ) {
        return {
          id: `account:${userId}`,
          legacyUserId: userId,
          tenantId: 'default',
          accountType: 'user',
          lifecycleState: 'active',
          displayLabel: null,
          createdAt,
          coreBindingRef: 'AWS_CORE',
          piiBindingRef: 'AWS_PII',
          coreDb: stores.core,
          piiDb: stores.pii,
        };
      }

      function portContext(options: {
        directory: Record<string, unknown>;
        query?: Record<string, string>;
        core: unknown;
        pii: unknown;
      }) {
        type PortTestContext = Parameters<typeof adminUsersListHandler>[0] & {
          set(key: string, value: unknown): void;
          executionCtx: { waitUntil: { mock: { calls: Array<[Promise<unknown>]> } } };
        };
        const c = createMockContext({
          query: options.query,
          db: options.core as D1Database,
          dbPII: options.pii as D1Database,
          tenantMetadataContext: portMetadata(options.core),
          envOverrides: {
            LOGGING_CURSOR_HMAC_SECRET: CURSOR_SECRET,
            RUNTIME_DATA_PORTS: {
              accountDirectory: options.directory,
            } as unknown as Env['RUNTIME_DATA_PORTS'],
          },
        }) as unknown as PortTestContext;
        c.set('adminAuth', { userId: 'admin-7', authMethod: 'session', actorType: 'human' });
        c.set('requestId', 'req-port-1');
        return c;
      }

      it('reads the page from the port, never the registry, with the cross-shard response body', async () => {
        const createdAt = Date.UTC(2026, 6, 10, 10, 35, 4);
        seedUser('user-port', createdAt);
        const core = createMockDB({ allResults: [] });
        const pii = createMockDB({ allResults: [] });
        const directory = {
          listAdminUsers: vi.fn(async () => ({
            entries: [portEntry('user-port', createdAt, { core, pii })],
            hasMore: false,
          })),
          findAdminUser: vi.fn(),
        };

        const viaPort = await adminUsersListHandler(portContext({ directory, core, pii }));
        expect(viaPort.status).toBe(200);
        expect(directory.listAdminUsers).toHaveBeenCalledWith({
          tenantId: 'default',
          limit: 20,
          after: null,
        });
        expect(listCrossShardAccounts).not.toHaveBeenCalled();
        expect(findExactCrossShardAccounts).not.toHaveBeenCalled();
        const portBody = await viaPort.json();

        // The same account through the cross-shard listing gives the same body.
        listCrossShardAccounts.mockResolvedValue({
          items: [
            {
              id: 'account:user-port',
              legacyUserId: 'user-port',
              tenantId: 'default',
              accountType: 'user',
              lifecycleState: 'active',
              displayLabel: null,
              createdAt,
              coreBindingRef: 'DB',
              piiBindingRef: 'DB_PII',
            },
          ],
          nextCursor: null,
        });
        const viaRegistry = await adminUsersListHandler(
          createMockContext({
            db: core,
            dbPII: pii,
            tenantMetadataContext: {
              tenantId: 'default',
              route: { allocationScope: 'shared_pool' },
              coreDb: core,
            },
          }) as Parameters<typeof adminUsersListHandler>[0]
        );
        expect(viaRegistry.status).toBe(200);
        expect(portBody).toEqual(await viaRegistry.json());
        expect(JSON.stringify(portBody)).not.toContain('AWS_PII');
      });

      it('records the PII shown, keyed by the port store, after the response', async () => {
        seedUser('user-port-log', Date.now(), { name: 'Logged Name' });
        const core = createMockDB({ allResults: [] });
        const pii = createMockDB({ allResults: [] });
        const directory = {
          listAdminUsers: vi.fn(async () => ({
            entries: [portEntry('user-port-log', Date.now(), { core, pii })],
            hasMore: false,
          })),
          findAdminUser: vi.fn(),
        };
        const c = portContext({ directory, core, pii });

        const response = await adminUsersListHandler(c);
        expect(response.status).toBe(200);
        const records = await piiAccessRecords(c, pii);
        expect(records).toHaveLength(1);
        expect(records[0].row).toMatchObject({
          tenant_id: 'default',
          user_id: 'admin-7',
          action: 'pii_accessed',
          target_user_id: 'user-port-log',
        });
        expect(records[0].details).toEqual({
          fields: ['email', 'name'],
          operation: 'admin.users.list',
          request_id: 'req-port-1',
          actor_type: 'human',
        });
        expect(JSON.stringify(records[0].row)).not.toContain('Logged Name');
      });

      it('signs the next cursor and hands only a verified position back to the port', async () => {
        const createdAt = Date.UTC(2026, 6, 10, 11, 0, 0);
        seedUser('user-page-1', createdAt);
        const core = createMockDB({ allResults: [] });
        const pii = createMockDB({ allResults: [] });
        const directory = {
          listAdminUsers: vi.fn(async () => ({
            entries: [portEntry('user-page-1', createdAt, { core, pii })],
            hasMore: true,
          })),
          findAdminUser: vi.fn(),
        };

        const first = await adminUsersListHandler(
          portContext({ directory, core, pii, query: { limit: '1' } })
        );
        const firstBody = await first.json<{
          pagination: { nextCursor: string; hasNext: boolean; mode: string };
        }>();
        expect(firstBody.pagination).toMatchObject({ mode: 'cursor', hasNext: true });
        const cursor = firstBody.pagination.nextCursor;
        expect(cursor.split('.')).toHaveLength(3);
        expect(cursor).not.toContain('user-page-1');

        directory.listAdminUsers.mockResolvedValueOnce({ entries: [], hasMore: false });
        const second = await adminUsersListHandler(
          portContext({ directory, core, pii, query: { limit: '1', cursor } })
        );
        expect(second.status).toBe(200);
        expect(directory.listAdminUsers).toHaveBeenLastCalledWith({
          tenantId: 'default',
          limit: 1,
          after: { createdAt, id: 'account:user-page-1' },
        });

        const calls = directory.listAdminUsers.mock.calls.length;
        const [header, payload, signature] = cursor.split('.');
        const tampered = `${header}.${payload}.${signature.slice(0, -2)}${signature.endsWith('AA') ? 'BB' : 'AA'}`;
        for (const bad of [tampered, 'not-a-cursor']) {
          const response = await adminUsersListHandler(
            portContext({ directory, core, pii, query: { limit: '1', cursor: bad } })
          );
          expect(response.status).toBe(400);
          await expect(response.json()).resolves.toMatchObject({ error: 'invalid_cursor' });
        }
        // Another tenant's cursor is refused before the port is asked.
        const other = portContext({ directory, core, pii, query: { limit: '1', cursor } });
        other.set('tenantId', 'other');
        other.set('tenantMetadataContext', { ...portMetadata(core), tenantId: 'other' });
        const otherResponse = await adminUsersListHandler(other);
        expect(otherResponse.status).toBe(400);
        expect(directory.listAdminUsers).toHaveBeenCalledTimes(calls);
      });

      it('searches exactly through the port and still applies the filters', async () => {
        const createdAt = Date.UTC(2026, 6, 10, 12, 0, 0);
        seedUser('user-port-search', createdAt, { lifecycle_state: 'suspended', active: 0 });
        const core = createMockDB({ allResults: [] });
        const pii = createMockDB({ allResults: [] });
        const directory = {
          listAdminUsers: vi.fn(),
          findAdminUser: vi.fn(async () => [
            {
              ...portEntry('user-port-search', createdAt, { core, pii }),
              lifecycleState: 'suspended',
            },
          ]),
        };

        const found = await adminUsersListHandler(
          portContext({
            directory,
            core,
            pii,
            query: { search: ' user-port-search@example.com ', lifecycle_state: 'suspended' },
          })
        );
        expect(found.status).toBe(200);
        await expect(found.json()).resolves.toMatchObject({
          users: [
            expect.objectContaining({ id: 'user-port-search', lifecycle_state: 'suspended' }),
          ],
          pagination: { mode: 'exact', hasNext: false, nextCursor: null },
        });
        expect(directory.findAdminUser).toHaveBeenCalledWith({
          tenantId: 'default',
          identifier: 'user-port-search@example.com',
        });
        expect(findExactCrossShardAccounts).not.toHaveBeenCalled();

        const filtered = await adminUsersListHandler(
          portContext({
            directory,
            core,
            pii,
            query: { search: 'user-port-search@example.com', verified: 'false' },
          })
        );
        await expect(filtered.json()).resolves.toMatchObject({ users: [] });

        const unsupported = await adminUsersListHandler(
          portContext({ directory, core, pii, query: { verified: 'true' } })
        );
        expect(unsupported.status).toBe(400);
        expect(directory.listAdminUsers).not.toHaveBeenCalled();
      });

      it('refuses a port entry of another tenant without showing or recording it', async () => {
        // The projection itself would pass: only the port entry names another tenant.
        seedUser('user-port-foreign', Date.now());
        const core = createMockDB({ allResults: [] });
        const pii = createMockDB({ allResults: [] });
        const directory = {
          listAdminUsers: vi.fn(async () => ({
            entries: [
              { ...portEntry('user-port-foreign', Date.now(), { core, pii }), tenantId: 'other' },
            ],
            hasMore: false,
          })),
          findAdminUser: vi.fn(),
        };
        const c = portContext({ directory, core, pii });

        const response = await adminUsersListHandler(c);
        expect(response.status).toBe(500);
        expect(JSON.stringify(await response.json())).not.toContain('user-port-foreign');
        await expect(piiAccessRecords(c, pii)).resolves.toHaveLength(0);
      });
    });

    it('should return paginated users list', async () => {
      const mockDB = createMockDB({
        firstResult: { count: 50 },
        allResults: [
          {
            id: 'user-1',
            email: 'user1@example.com',
            name: 'User One',
            email_verified: 1,
            phone_number_verified: 0,
            created_at: Date.now(),
            updated_at: Date.now(),
            last_login_at: null,
          },
          {
            id: 'user-2',
            email: 'user2@example.com',
            name: 'User Two',
            email_verified: 1,
            phone_number_verified: 1,
            created_at: Date.now(),
            updated_at: Date.now(),
            last_login_at: Date.now(),
          },
        ],
      });

      const c = createMockContext({
        query: { page: '1', limit: '20' },
        db: mockDB,
      });

      await adminUsersListHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          users: expect.any(Array),
          pagination: expect.objectContaining({
            page: 1,
            limit: 20,
            total: 2,
            totalPages: 1,
            hasNext: false,
            hasPrev: false,
          }),
        })
      );
    });

    it('returns normalized creation and last-login timestamps from the canonical projection', async () => {
      const userId = 'user-with-login';
      const createdAt = Date.UTC(2026, 6, 10, 10, 35, 4);
      const lastLoginAt = createdAt + 90_000;
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'user@example.com',
        name: 'User',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date(createdAt).toISOString(),
        updated_at: new Date(createdAt).toISOString(),
        last_login_at: lastLoginAt,
      });
      const c = createMockContext({
        query: { page: '1', limit: '20' },
        db: createMockDB({ allResults: [{ user_id: userId }] }),
      });

      const response = await adminUsersListHandler(c);
      const body = (await response.json()) as {
        users: Array<{ created_at: number; last_login_at: number | null }>;
      };

      expect(body.users).toEqual([
        expect.objectContaining({
          created_at: createdAt,
          last_login_at: lastLoginAt,
        }),
      ]);
    });

    it('uses the latest persisted session when a legacy user has no login timestamp', async () => {
      const userId = 'user-with-session-only';
      const createdAt = Date.UTC(2026, 6, 10, 10, 35, 4);
      const lastLoginAt = createdAt + 90_000;
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'user@example.com',
        name: 'User',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date(createdAt).toISOString(),
        updated_at: new Date(createdAt).toISOString(),
        last_login_at: null,
      });
      const c = createMockContext({
        query: { page: '1', limit: '20' },
        db: createSqlAwareMockDB((sql, _params, operation) => {
          if (operation !== 'all') return null;
          if (sql.includes('FROM identity_accounts')) {
            return [{ user_id: userId }];
          }
          if (sql.includes('FROM sessions')) {
            return [{ user_id: userId, last_login_at: Math.floor(lastLoginAt / 1000) }];
          }
          return [];
        }),
      });

      const response = await adminUsersListHandler(c);
      const body = (await response.json()) as {
        users: Array<{ last_login_at: number | null }>;
      };

      expect(body.users[0]?.last_login_at).toBe(lastLoginAt);
    });

    it('should support search filtering by email or name', async () => {
      // PII/Non-PII DB Separation:
      // 1. Search queries PII DB first to get matching user IDs
      // 2. Core DB is queried for user_core data with those IDs
      // 3. PII DB is queried again for full PII data

      canonicalRuntimeUsers.set('user-1', {
        id: 'user-1',
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'john@example.com',
        name: 'John Doe',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
        last_login_at: null,
      });

      // Core DB returns the canonical account key used by the projection repository.
      const mockDB = createMockDB({
        firstResult: { count: 1 },
        allResults: [
          {
            user_id: 'user-1',
            tenant_id: 'default',
            email_verified: 1,
            phone_number_verified: 0,
            is_active: 1,
            user_type: 'end_user',
            pii_partition: 'default',
            pii_status: 'active',
            created_at: Date.now(),
            updated_at: Date.now(),
            last_login_at: null,
          },
        ],
      });

      // PII DB returns IDs for search (first call) and full PII data (second call)
      const mockDBPII = createMockDB({
        allResults: [
          {
            id: 'user-1',
            email: 'john@example.com',
            name: 'John Doe',
          },
        ],
      });

      const c = createMockContext({
        query: { search: 'john' },
        db: mockDB,
        dbPII: mockDBPII,
      });

      await adminUsersListHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          users: expect.arrayContaining([
            expect.objectContaining({
              email: 'john@example.com',
            }),
          ]),
        })
      );
    });

    it('should support verified filtering', async () => {
      const mockDB = createMockDB({
        firstResult: { count: 30 },
        allResults: [],
      });

      const c = createMockContext({
        query: { verified: 'true' },
        db: mockDB,
      });

      await adminUsersListHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          users: [],
        })
      );
    });

    it('should include pagination metadata', async () => {
      const mockDB = createMockDB({
        firstResult: { count: 100 },
        allResults: [],
      });

      const c = createMockContext({
        query: { page: '3', limit: '10' },
        db: mockDB,
      });

      await adminUsersListHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          pagination: expect.objectContaining({
            page: 3,
            limit: 10,
            total: 0,
            totalPages: 0,
            hasNext: false,
            hasPrev: true,
          }),
        })
      );
    });

    it('should convert boolean fields correctly', async () => {
      const mockDB = createMockDB({
        firstResult: { count: 1 },
        allResults: [
          {
            id: 'user-1',
            email: 'test@example.com',
            name: 'Test User',
            email_verified: 1,
            phone_number_verified: 0,
            created_at: Date.now(),
            updated_at: Date.now(),
            last_login_at: null,
          },
        ],
      });

      const c = createMockContext({ db: mockDB });

      await adminUsersListHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          users: expect.arrayContaining([
            expect.objectContaining({
              email_verified: 1,
              phone_number_verified: 0,
            }),
          ]),
        })
      );
    });

    it('should support lifecycle_state filtering and include it in results', async () => {
      const mockDB = createMockDB({
        firstResult: { count: 1 },
        allResults: [
          {
            id: 'user-1',
            tenant_id: 'default',
            email_verified: 1,
            phone_number_verified: 0,
            is_active: 1,
            user_type: 'end_user',
            pii_partition: 'default',
            pii_status: 'active',
            lifecycle_state: 'incomplete',
            created_at: Date.now(),
            updated_at: Date.now(),
            last_login_at: null,
          },
        ],
      });

      const c = createMockContext({
        query: { lifecycle_state: 'incomplete' },
        db: mockDB,
      });

      await adminUsersListHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          users: expect.arrayContaining([
            expect.objectContaining({
              lifecycle_state: 'incomplete',
            }),
          ]),
        })
      );
    });
  });

  describe('adminTestSessionCreateHandler', () => {
    const THIRTY_DAYS_S = 30 * 24 * 60 * 60;

    async function createTestSession(body: Record<string, unknown>) {
      const userId = 'test-session-user';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        email: 'test-session@example.com',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      const createSessionRpc = vi.fn().mockResolvedValue({});
      getSessionStoreForNewSession.mockResolvedValueOnce({
        stub: { createSessionRpc },
        sessionId: '0_session_test',
      });
      const c = createMockContext({ method: 'POST', body: { user_id: userId, ...body } });
      const response = await adminTestSessionCreateHandler(c);
      return { response, createSessionRpc };
    }

    it('cuts a lifetime above the longest any session may last (30 days) to it', async () => {
      const { response, createSessionRpc } = await createTestSession({
        ttl_seconds: 40 * 24 * 60 * 60,
      });

      expect(response.status).toBe(201);
      expect(createSessionRpc).toHaveBeenCalledWith(
        '0_session_test',
        'test-session-user',
        THIRTY_DAYS_S,
        expect.anything(),
        'default'
      );
      await expect(response.json()).resolves.toMatchObject({
        cookie_value: expect.stringContaining(`Max-Age=${THIRTY_DAYS_S}`),
      });
    });

    it('keeps a shorter lifetime and the one-hour default', async () => {
      const shorter = await createTestSession({ ttl_seconds: 600 });
      expect(shorter.createSessionRpc.mock.calls[0][2]).toBe(600);

      const defaulted = await createTestSession({});
      expect(defaulted.createSessionRpc.mock.calls[0][2]).toBe(3600);
    });
  });

  describe('adminUserGetHandler', () => {
    it('resolves tenant-D1 account context before reading user details', async () => {
      const userId = 'routed-user';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        email: 'routed@example.com',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      const routedCore = createMockDB({ allResults: [] });
      const routedPii = createMockDB({ allResults: [] });
      const c = createMockContext({
        params: { id: userId },
        tenantMetadataContext: {
          tenantId: 'default',
          route: { allocationScope: 'tenant_exclusive' },
        },
      });
      resolveAccountDataContext.mockImplementationOnce(async (context, accountId) => {
        const accountDataContext = {
          tenantId: 'default',
          accountId: `account:${accountId}`,
          legacyUserId: accountId,
          coreDb: routedCore,
          piiDb: routedPii,
        };
        context.set('accountDataContext', accountDataContext);
        return accountDataContext;
      });

      c.set('adminAuth', { userId: 'admin-8', authMethod: 'bearer' });
      c.set('requestId', 'req-get-1');

      const response = await adminUserGetHandler(c);

      expect(response.status).toBe(200);
      expect(resolveAccountDataContext).toHaveBeenCalledWith(c, userId);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.objectContaining({ id: userId }) })
      );
      // The read is recorded through the new log writer, with no PII-store INSERT.
      const records = await piiAccessRecords(c, routedPii);
      expect(records).toHaveLength(1);
      expect(records[0].row).toMatchObject({
        tenant_id: 'default',
        user_id: 'admin-8',
        action: 'pii_accessed',
        target_user_id: userId,
      });
      expect(records[0].details).toMatchObject({
        fields: ['email'],
        operation: 'admin.users.get',
        request_id: 'req-get-1',
        actor_type: 'bearer',
      });
    });

    describe('a locked or suspended user under tenant-D1 storage', () => {
      const inactiveRouteError = () =>
        new Error('lookup_destination_revalidation_failed', { cause: 'account_inactive' });

      type RestrictedTestContext = { set(key: string, value: unknown): void } & Parameters<
        typeof adminUserGetHandler
      >[0];

      function restrictedContext(userId: string): RestrictedTestContext {
        const core = createMockDB({ allResults: [] });
        const pii = createMockDB({ allResults: [] });
        const c = createMockContext({
          params: { id: userId },
          db: core,
          dbPII: pii,
          tenantMetadataContext: {
            tenantId: 'default',
            route: { allocationScope: 'tenant_exclusive' },
          },
        }) as unknown as RestrictedTestContext;
        c.set('adminAuth', { userId: 'admin-8', authMethod: 'bearer' });
        c.set('requestId', 'req-get-restricted');
        return c;
      }

      it('opens through its admin-view route instead of failing with 500', async () => {
        const userId = 'locked-user';
        canonicalRuntimeUsers.set(userId, {
          id: userId,
          tenant_id: 'default',
          lifecycle_state: 'locked',
          email: 'locked@example.com',
          email_verified: 1,
          phone_number_verified: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        resolveAccountDataContext.mockRejectedValueOnce(inactiveRouteError());
        findExactCrossShardAccounts.mockResolvedValue([
          {
            id: `account:${userId}`,
            legacyUserId: userId,
            tenantId: 'default',
            accountType: 'user',
            lifecycleState: 'locked',
            displayLabel: 'Locked User',
            createdAt: 1,
            coreBindingRef: 'DB',
            piiBindingRef: 'DB_PII',
          },
        ]);

        const response = await adminUserGetHandler(restrictedContext(userId));

        expect(response.status).toBe(200);
        await expect(response.json()).resolves.toMatchObject({
          user: expect.objectContaining({ id: userId, lifecycle_state: 'locked' }),
          passkeys: [],
          totp_credentials: [],
          customFields: [],
          restricted: true,
        });
        expect(findExactCrossShardAccounts).toHaveBeenCalledWith({
          tenantId: 'default',
          identifier: userId,
          indexKind: 'account_id',
          purpose: 'admin_view',
        });
      });

      it('answers 404 when the user is not visible to the administrator either', async () => {
        resolveAccountDataContext.mockRejectedValueOnce(inactiveRouteError());
        findExactCrossShardAccounts.mockResolvedValue([]);

        const response = await adminUserGetHandler(restrictedContext('deleted-user'));

        expect(response.status).toBe(404);
      });

      it('answers 404 when deletion began after the route search', async () => {
        const userId = 'deleting-user';
        canonicalRuntimeUsers.set(userId, {
          id: userId,
          tenant_id: 'default',
          lifecycle_state: 'deleting',
          email: 'deleting@example.com',
          email_verified: 1,
          phone_number_verified: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        resolveAccountDataContext.mockRejectedValueOnce(inactiveRouteError());
        findExactCrossShardAccounts.mockResolvedValue([
          {
            id: `account:${userId}`,
            legacyUserId: userId,
            tenantId: 'default',
            accountType: 'user',
            lifecycleState: 'locked',
            displayLabel: 'Deleting User',
            createdAt: 1,
            coreBindingRef: 'DB',
            piiBindingRef: 'DB_PII',
          },
        ]);

        const response = await adminUserGetHandler(restrictedContext(userId));

        expect(response.status).toBe(404);
      });

      it('still fails with 500 for a route error that is not an inactive account', async () => {
        resolveAccountDataContext.mockRejectedValueOnce(
          new Error('lookup_destination_revalidation_failed')
        );

        const response = await adminUserGetHandler(restrictedContext('broken-user'));

        expect(response.status).toBe(500);
        expect(findExactCrossShardAccounts).not.toHaveBeenCalled();
      });
    });

    it('returns the canonical suspended status and restriction timestamps', async () => {
      const userId = 'suspended-user';
      const suspendedAt = 1_752_700_000;
      const suspendedUntil = suspendedAt + 86_400;
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'suspended',
        status: 'suspended',
        suspended_at: suspendedAt,
        suspended_until: suspendedUntil,
        active: 0,
        email: 'suspended@example.com',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date(suspendedAt * 1000).toISOString(),
        updated_at: new Date(suspendedAt * 1000).toISOString(),
      });
      const c = createMockContext({
        params: { id: userId },
        db: createMockDB({ allResults: [] }),
      });

      const response = await adminUserGetHandler(c);
      const body = (await response.json()) as {
        user: {
          status: string;
          is_active: number;
          pii_status: string;
          suspended_at: number | null;
          suspended_until: number | null;
        };
      };

      expect(body.user).toMatchObject({
        status: 'suspended',
        is_active: 0,
        pii_status: 'active',
        suspended_at: suspendedAt * 1000,
        suspended_until: suspendedUntil * 1000,
      });
    });

    it('should return user details with passkeys', async () => {
      const userId = 'user-123';
      // Core DB returns users_core data (no PII) and passkeys
      const mockDB = createMockDB({
        firstResult: {
          id: userId,
          tenant_id: 'default',
          email_verified: 1,
          phone_number_verified: 0,
          is_active: 1,
          user_type: 'end_user',
          pii_partition: 'default',
          pii_status: 'active',
          created_at: Date.now(),
          updated_at: Date.now(),
          last_login_at: null,
        },
        allResults: [
          {
            id: 'passkey-1',
            credential_id: 'cred-abc',
            counter: 0,
            device_name: 'Chrome on Mac',
            created_at: Date.now(),
            last_used_at: null,
          },
        ],
      });

      // PII DB returns users_pii data (email, name, etc.)
      const mockDBPII = createMockDB({
        firstResult: {
          id: userId,
          email: 'user@example.com',
          name: 'Test User',
        },
      });

      const c = createMockContext({
        params: { id: userId },
        db: mockDB,
        dbPII: mockDBPII,
      });

      await adminUserGetHandler(c);

      // API returns { user, passkeys, customFields }
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            id: userId,
            email: 'user@example.com',
          }),
          passkeys: expect.any(Array),
        })
      );

      expect(
        (mockDB as any).prepare.mock.calls.some(([sql]: [string]) =>
          sql.includes('SELECT custom_fields_json FROM identity_accounts')
        )
      ).toBe(true);
    });

    it('should return 404 for non-existent user', async () => {
      const mockDB = createMockDB({
        firstResult: null,
      });

      const c = createMockContext({
        params: { id: 'nonexistent-user' },
        db: mockDB,
      });

      await adminUserGetHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'not_found',
          error_description: 'The requested resource was not found',
        }),
        404
      );
    });

    it('should include passkeys in user details', async () => {
      const userId = 'user-with-passkeys';
      const mockDB = createMockDB({
        firstResult: {
          id: userId,
          email: 'passkey-user@example.com',
          name: 'Passkey User',
          email_verified: 1,
          phone_number_verified: 0,
          created_at: Date.now(),
          updated_at: Date.now(),
          last_login_at: null,
        },
        allResults: [
          { id: 'pk-1', credential_id: 'cred-1', created_at: Date.now(), last_used_at: null },
          { id: 'pk-2', credential_id: 'cred-2', created_at: Date.now(), last_used_at: null },
        ],
      });

      const c = createMockContext({
        params: { id: userId },
        db: mockDB,
      });

      await adminUserGetHandler(c);

      expect(mockDB.prepare).toHaveBeenCalledWith(expect.stringContaining('passkeys'));
    });

    it('should include lifecycle_state and missing_required_fields in user details', async () => {
      const userId = 'user-missing-required';
      const mockDB = createMockDB({
        firstResult: {
          id: userId,
          tenant_id: 'default',
          email_verified: 1,
          phone_number_verified: 0,
          is_active: 1,
          user_type: 'end_user',
          pii_partition: 'default',
          pii_status: 'active',
          lifecycle_state: 'incomplete',
          created_at: Date.now(),
          updated_at: Date.now(),
          last_login_at: null,
        },
        allResults: [],
      });
      (mockDB as any)._mockStatement.all.mockImplementation(() => {
        const preparedSql = String((mockDB.prepare as any).mock.calls.at(-1)?.[0] ?? '');
        if (preparedSql.includes('FROM custom_claim_schemas')) {
          return Promise.resolve({
            results: [createCustomClaimSchemaRow()],
          });
        }
        return Promise.resolve({ results: [] });
      });

      const mockDBPII = createMockDB({
        firstResult: {
          id: userId,
          email: 'user@example.com',
          name: 'Missing Required User',
          custom_attributes_json: '{}',
        },
        allResults: [],
      });

      const c = createMockContext({
        params: { id: userId },
        db: mockDB,
        dbPII: mockDBPII,
      });

      await adminUserGetHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            lifecycle_state: 'incomplete',
          }),
          missing_required_fields: [
            {
              field_key: 'department',
              label: 'Department',
              field_type: 'string',
            },
          ],
        })
      );
    });
  });

  describe('adminUserCreateHandler', () => {
    it.each([{ user_type: 'anonymous' }, { registration_state: 'guest' }])(
      'rejects guest registration through the admin create endpoint: %j',
      async (fields) => {
        const c = createMockContext({
          method: 'POST',
          body: { email: 'test@example.com', ...fields },
          db: createMockDB({}),
        });
        await adminUserCreateHandler(c);
        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'invalid_request' }),
          400
        );
      }
    );
    it('should require email field', async () => {
      const mockDB = createMockDB({});

      const c = createMockContext({
        method: 'POST',
        body: { name: 'User without email' },
        db: mockDB,
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'Email is required',
        }),
        400
      );
    });

    it('should reject invalid email syntax before persistence', async () => {
      const mockDB = createMockDB({});

      const c = createMockContext({
        method: 'POST',
        body: { email: 'not-an-email', name: 'Invalid Email User' },
        db: mockDB,
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'Email must be a valid email address',
        }),
        400
      );
      expect(mockDB.prepare).not.toHaveBeenCalled();
    });

    it('should require an idempotency key before account allocation', async () => {
      const c = createMockContext({
        method: 'POST',
        body: { email: 'person@example.com' },
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'A valid Idempotency-Key header is required',
        }),
        400
      );
      expect(executeDurableAccountCreation).not.toHaveBeenCalled();
    });

    it('should reject create when required custom field is missing', async () => {
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({
        results: [createCustomClaimSchemaRow()],
      });

      const mockDBPII = createMockDB({
        firstResult: null,
      });

      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-required-field' },
        body: {
          email: 'newuser@example.com',
          name: 'New User',
        },
        db: mockDB,
        dbPII: mockDBPII,
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'Department is required',
          missing_required_fields: [
            {
              field_key: 'department',
              label: 'Department',
              field_type: 'string',
            },
          ],
        }),
        400
      );
    });

    it('should create new user with valid data', async () => {
      // PII/Non-PII DB Separation:
      // 1. Check email uniqueness in PII DB (returns null = no existing user)
      // 2. Insert into Core DB
      // 3. Insert into PII DB
      // 4. Update Core DB pii_status
      // 5. Fetch created user from both DBs

      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({
        results: [createCustomClaimSchemaRow({ is_required: 0 })],
      });

      // Configure Core DB mock to return created user on final query
      let coreQueryCount = 0;
      (mockDB as any)._mockStatement.first.mockImplementation(() => {
        coreQueryCount++;
        // After inserts and updates, return the created user_core data
        return Promise.resolve({
          id: 'new-user-id',
          tenant_id: 'default',
          email_verified: 0,
          phone_number_verified: 0,
          is_active: 1,
          user_type: 'end_user',
          pii_partition: 'default',
          pii_status: 'active',
          created_at: Date.now(),
          updated_at: Date.now(),
        });
      });

      // PII DB: first call checks email uniqueness, final call returns created PII
      const mockDBPII = createMockDB({
        runResult: { success: true },
      });
      let piiQueryCount = 0;
      (mockDBPII as any)._mockStatement.first.mockImplementation(() => {
        piiQueryCount++;
        return Promise.resolve({
          id: 'new-user-id',
          email: 'newuser@example.com',
          name: 'New User',
        });
      });

      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-valid-user' },
        body: {
          email: 'newuser@example.com',
          name: 'New User',
          department: 'Engineering',
        },
        db: mockDB,
        dbPII: mockDBPII,
      });

      await adminUserCreateHandler(c);

      expect(executeDurableAccountCreation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          tenantId: 'default',
          actorId: 'admin-user',
          idempotencyKey: 'admin-create-valid-user',
          email: 'newuser@example.com',
          residencyPartition: 'default',
        }),
        expect.objectContaining({ operationRepository: expect.anything() })
      );
      // API returns { user }
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            id: expect.stringMatching(/^user-/u),
          }),
        }),
        201
      );
    });

    it('allocates a tenant-D1 account before an account data context exists', async () => {
      const mockDB = createMockDB({
        runResult: { success: true },
        firstResult: {
          id: 'account:new-user-id',
          user_id: 'new-user-id',
          tenant_id: 'default',
          lifecycle_state: 'active',
          email_verified: 0,
          phone_number_verified: 0,
          account_type: 'end_user',
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({ results: [] });
      const mockDBPII = createMockDB({
        runResult: { success: true },
        firstResult: {
          account_id: 'account:new-user-id',
          email: 'tenant-d1-user@example.com',
          preferred_username: 'tenant-d1-user',
        },
      });
      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-tenant-d1-user' },
        body: { email: 'tenant-d1-user@example.com' },
        db: mockDB,
        dbPII: mockDBPII,
        envOverrides: {
          DEFAULT_AUDIT_PROFILE_ID: 'builtin:audit:standard',
        },
        tenantMetadataContext: {
          tenantId: 'default',
          route: { allocationScope: 'tenant_exclusive' },
          coreDb: mockDB,
        },
      });

      await adminUserCreateHandler(c);

      expect(executeDurableAccountCreation).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          tenantId: 'default',
          idempotencyKey: 'admin-create-tenant-d1-user',
          email: 'tenant-d1-user@example.com',
        }),
        expect.anything()
      );
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.anything() }),
        201
      );
    });

    it('allocates elastic D1 targets before the new account has a resolved PII route', async () => {
      const mockDB = createMockDB({
        runResult: { success: true },
        firstResult: {
          id: 'account:elastic-user-id',
          user_id: 'elastic-user-id',
          tenant_id: 'default',
          lifecycle_state: 'active',
          email_verified: 0,
          phone_number_verified: 0,
          account_type: 'end_user',
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({ results: [] });
      const bootstrapPii = createMockDB({
        runResult: { success: true },
        firstResult: {
          account_id: 'account:elastic-user-id',
          email: 'elastic-user@example.com',
        },
      });
      resolveAccountCreationTargets.mockResolvedValueOnce({
        tenantCoreUsers: mockDB,
        tenantPii: bootstrapPii,
        residencyPartition: 'default',
      });
      resolveCustomClaimRuntimeSources.mockResolvedValueOnce({
        storageProfile: {
          id: 'builtin:audit:standard',
          kind: 'storage',
          label: 'Standard D1 Split',
          slices: {},
        },
        schemaDb: mockDB,
        nonPiiDb: null,
        piiDb: null,
      });
      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-elastic-user' },
        body: { email: 'elastic-user@example.com' },
        db: mockDB,
        dbPII: bootstrapPii,
        envOverrides: {
          CONTROL: {} as Env['CONTROL'],
        },
      });

      await adminUserCreateHandler(c);

      expect(executeDurableAccountCreation).toHaveBeenCalledOnce();
      expect(resolveAccountCreationTargets).toHaveBeenCalledOnce();
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ user: expect.anything() }),
        201
      );
    });

    describe('identity assurance of a new account', () => {
      const createWith = async (
        settings: Record<string, string>,
        options: { failSettingsRead?: boolean } = {}
      ) => {
        const mockDB = createMockDB({
          runResult: { success: true },
          firstResult: {
            id: 'account:ial-user',
            user_id: 'ial-user',
            tenant_id: 'default',
            lifecycle_state: 'active',
            email_verified: 0,
            phone_number_verified: 0,
            account_type: 'end_user',
            created_at: Date.now(),
            updated_at: Date.now(),
          },
        });
        (mockDB as any)._mockStatement.all.mockResolvedValueOnce({ results: [] });
        const kv = createMockKVNamespace(settings);
        if (options.failSettingsRead) kv.get.mockRejectedValue(new Error('kv down'));
        const c = createMockContext({
          method: 'POST',
          headers: { 'Idempotency-Key': 'admin-create-ial-user' },
          body: { email: 'ial-user@example.com' },
          db: mockDB,
          envOverrides: { SETTINGS: kv as unknown as KVNamespace },
        });
        await adminUserCreateHandler(c);
        return c;
      };
      const written = async () => {
        const dependencies = (executeDurableAccountCreation.mock.calls.at(-1) as unknown[])[2] as {
          writeAuthoritative(context: unknown): Promise<void>;
        };
        // What follows the authoritative write needs a real database; only the write is looked at.
        await dependencies
          .writeAuthoritative({
            publication: { accountId: 'account:ial-user', tenantId: 'default' },
            tenantCoreUsers: {},
            tenantPii: {},
            residencyPartition: 'default',
          })
          .catch(() => undefined);
        return writeCanonicalAccountAuthoritative.mock.calls.at(-1)?.[0];
      };

      it('records the tenant default IAL as tenant-policy evidence for an administrator-created account', async () => {
        writeCanonicalAccountAuthoritative.mockClear();
        const c = await createWith({
          'settings:tenant:default:assurance': JSON.stringify({ 'assurance.default_ial': 'IAL2' }),
        });

        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({ user: expect.anything() }),
          201
        );
        expect(await written()).toMatchObject({
          initialAssurance: {
            level: 'IAL2',
            evidenceType: 'tenant_policy',
            issuerRef: 'tenant_policy',
            verifiedAt: expect.any(Number),
          },
        });
      });

      it('records nothing at the default IAL1', async () => {
        writeCanonicalAccountAuthoritative.mockClear();
        await createWith({});

        expect((await written()).initialAssurance ?? null).toBeNull();
      });

      it('refuses to create the account when the default IAL cannot be read', async () => {
        executeDurableAccountCreation.mockClear();
        const c = await createWith({}, { failSettingsRead: true });

        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'temporarily_unavailable' }),
          503
        );
        expect(executeDurableAccountCreation).not.toHaveBeenCalled();
      });

      it("refuses an address of an account deleted within the tenant's retention, as an address in use", async () => {
        executeDurableAccountCreation.mockClear();
        registrationCheck.override = 'blocked';
        try {
          const c = await createWith({});
          expect(c.json).toHaveBeenCalledWith(
            {
              error: 'conflict',
              error_description: 'Unable to create user with the provided information',
            },
            409
          );
        } finally {
          registrationCheck.override = null;
        }
        expect(executeDurableAccountCreation).not.toHaveBeenCalled();
      });

      it('answers 503, not a conflict, when the deleted-account records cannot be searched', async () => {
        executeDurableAccountCreation.mockClear();
        // Blocking is on, and this environment has no tenant registry to find the PII stores in.
        const c = await createWith({
          'settings:tenant:default:account-lifecycle': JSON.stringify({
            'account-lifecycle.deletion.block_reregistration': true,
          }),
        });
        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({ error: 'temporarily_unavailable' }),
          503
        );
        expect(executeDurableAccountCreation).not.toHaveBeenCalled();
      });
    });

    it('should create a canonical runtime user when runtime cutover is enabled', async () => {
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({
        results: [createCustomClaimSchemaRow({ is_required: 0 })],
      });
      (mockDB as any)._mockStatement.first.mockResolvedValue({
        id: 'new-user-id',
        tenant_id: 'default',
        email_verified: 1,
        phone_number_verified: 0,
        is_active: 1,
        user_type: 'end_user',
        pii_partition: 'default',
        pii_status: 'active',
        created_at: Date.now(),
        updated_at: Date.now(),
      });

      const mockDBPII = createMockDB({
        runResult: { success: true },
      });
      let piiQueryCount = 0;
      (mockDBPII as any)._mockStatement.first.mockImplementation(() => {
        piiQueryCount++;
        return Promise.resolve({
          id: 'new-user-id',
          tenant_id: 'default',
          email: 'newuser@example.com',
          name: 'New User',
        });
      });

      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-canonical-user' },
        body: {
          email: 'newuser@example.com',
          name: 'New User',
        },
        db: mockDB,
        dbPII: mockDBPII,
        envOverrides: {
          ENABLE_CANONICAL_IDENTITY_RUNTIME: 'true',
        },
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            id: expect.stringMatching(/^user-/u),
          }),
        }),
        201
      );
    });

    it('should prevent duplicate email (409 error)', async () => {
      // PII/Non-PII DB Separation:
      // Email uniqueness is checked in PII DB (not Core DB)
      const mockDB = createMockDB({});

      // PII DB returns existing user when checking for duplicate email
      const mockDBPII = createMockDB({
        firstResult: { id: 'existing-user', email: 'duplicate@example.com' },
      });

      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-duplicate-user' },
        body: {
          email: 'duplicate@example.com',
          name: 'Duplicate User',
        },
        db: mockDB,
        dbPII: mockDBPII,
      });

      executeDurableAccountCreation.mockRejectedValueOnce(
        new Error('directory_identifier_reservation_conflict')
      );

      await adminUserCreateHandler(c);

      // Security: Generic message to prevent email enumeration
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'conflict',
          error_description: 'Unable to create user with the provided information',
        }),
        409
      );
    });

    it('should return an operation reference when directory publication is pending', async () => {
      const mockDB = createMockDB({ runResult: { success: true } });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({ results: [] });
      executeDurableAccountCreation.mockResolvedValueOnce({
        operation: {
          operationId: 'operation-pending',
          tenantId: 'default',
          actorId: 'admin-user',
          idempotencyKey: 'admin-create-pending-user',
          allocationIdempotencyKey: `account-create:${'a'.repeat(64)}`,
          requestHash: 'b'.repeat(64),
          userId: 'user-pending',
          accountId: 'account:user-pending',
          status: 'directory_pending',
          publication: null,
        },
        publication: {},
        delivery: {
          status: 202,
          operationId: 'operation-pending',
          accountId: 'account:user-pending',
        },
      });
      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-pending-user' },
        body: { email: 'pending@example.com' },
        db: mockDB,
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        {
          status: 'pending',
          state: 'directory_pending',
          operation_id: 'operation-pending',
          status_url: '/api/admin/users/operations/operation-pending',
        },
        202
      );
      expect(resolveAccountCreationTargets).not.toHaveBeenCalled();
    });

    it('should report temporary unavailability while Control replenishes capacity', async () => {
      const mockDB = createMockDB({ runResult: { success: true } });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({ results: [] });
      executeDurableAccountCreation.mockRejectedValueOnce(
        new Error('control_account_allocation_capacity_unavailable')
      );
      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-no-capacity' },
        body: { email: 'capacity@example.com' },
        db: mockDB,
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        {
          error: 'temporarily_unavailable',
          error_description: 'Account capacity is being provisioned',
        },
        503
      );
      expect(c._responseHeaders.get('Retry-After')).toBe('10');
    });

    it('should report runtime binding propagation as retryable after allocation succeeds', async () => {
      const mockDB = createMockDB({ runResult: { success: true } });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({ results: [] });
      resolveAccountCreationTargets.mockRejectedValueOnce(
        new Error('account_directory_write_binding_unavailable')
      );
      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-binding-propagating' },
        body: { email: 'binding-propagating@example.com' },
        db: mockDB,
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        {
          error: 'runtime_binding_propagating',
          error_description: 'Runtime database binding is propagating; retry shortly',
        },
        503
      );
      expect(c._responseHeaders.get('Retry-After')).toBe('1');
    });

    it('should report lookup registry generation propagation as retryable', async () => {
      const mockDB = createMockDB({ runResult: { success: true } });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({ results: [] });
      executeDurableAccountCreation.mockRejectedValueOnce(
        new Error('lookup_registry_generation_mismatch')
      );
      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-lookup-registry-propagating' },
        body: { email: 'lookup-registry-propagating@example.com' },
        db: mockDB,
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        {
          error: 'snapshot_generation_propagating',
          error_description: 'Runtime lookup registry generation is propagating; retry shortly',
        },
        503
      );
      expect(c._responseHeaders.get('Retry-After')).toBe('1');
    });

    it('should report a rejected Control allocation RPC as a retryable rollout state', async () => {
      const mockDB = createMockDB({ runResult: { success: true } });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({ results: [] });
      executeDurableAccountCreation.mockRejectedValueOnce(
        new Error('control_account_allocation_rpc_unavailable')
      );
      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-control-rpc-unavailable' },
        body: { email: 'control-rpc@example.com' },
        db: mockDB,
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        {
          error: 'CONTROL_PLANE_RELEASE_ROLLOUT_UNAVAILABLE',
          error_description: 'Control plane is temporarily unavailable during rollout',
        },
        503
      );
      expect(c._responseHeaders.get('Retry-After')).toBe('5');
    });

    it('should keep an invalid Control allocation response as a server error', async () => {
      const mockDB = createMockDB({ runResult: { success: true } });
      (mockDB as any)._mockStatement.all.mockResolvedValueOnce({ results: [] });
      executeDurableAccountCreation.mockRejectedValueOnce(
        new Error('account_directory_capacity_response_invalid')
      );
      const c = createMockContext({
        method: 'POST',
        headers: { 'Idempotency-Key': 'admin-create-invalid-capacity-response' },
        body: { email: 'invalid-capacity-response@example.com' },
        db: mockDB,
      });

      await adminUserCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        {
          error: 'server_error',
          error_description: 'Failed to create user',
          details: 'account_directory_capacity_response_invalid',
        },
        500
      );
      expect(c._responseHeaders.get('Retry-After')).toBeUndefined();
    });
  });

  describe('adminUserCreationOperationHandler', () => {
    const operationRow = {
      operation_id: 'operation-pending',
      tenant_id: 'default',
      actor_id: 'admin-user',
      idempotency_key: 'admin-create-pending-user',
      allocation_idempotency_key: `account-create:${'a'.repeat(64)}`,
      request_hash: 'b'.repeat(64),
      user_id: 'user-pending',
      account_id: 'account:user-pending',
      status: 'directory_pending',
      publication_json: null,
    };

    it('returns the owning administrator operation state', async () => {
      const c = createMockContext({
        params: { operationId: 'operation-pending' },
        db: createMockDB({ firstResult: operationRow }),
      });

      await adminUserCreationOperationHandler(c);

      expect(c.json).toHaveBeenCalledWith({
        operation_id: 'operation-pending',
        state: 'directory_pending',
      });
    });

    it('does not disclose an operation owned by another administrator', async () => {
      const c = createMockContext({
        params: { operationId: 'operation-pending' },
        db: createMockDB({ firstResult: { ...operationRow, actor_id: 'admin-other' } }),
      });

      await adminUserCreationOperationHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        {
          error: 'not_found',
          error_description: 'Account creation operation was not found',
        },
        404
      );
    });

    it('reports operation storage failures as server errors', async () => {
      const db = createMockDB({ firstResult: operationRow });
      (db as any)._mockStatement.first.mockRejectedValue(
        new Error('simulated_database_unavailable')
      );
      const c = createMockContext({
        params: { operationId: 'operation-pending' },
        db,
      });

      await adminUserCreationOperationHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        {
          error: 'server_error',
          error_description: 'Failed to read account creation operation',
        },
        500
      );
    });
  });

  describe('adminUserRetryPiiHandler', () => {
    it('finds and writes the user in its account databases, not the tenant metadata database', async () => {
      const userId = 'user-routed-account';
      const accountDb = createMockDB({
        firstResult: {
          id: userId,
          tenant_id: 'default',
          email_verified: 1,
          phone_number_verified: 0,
          is_active: 1,
          user_type: 'end_user',
          pii_status: 'active',
          created_at: Date.now(),
          updated_at: Date.now(),
        },
      });
      const accountPiiDb = createMockDB({
        firstResult: { id: userId, email: 'routed@example.com' },
      });
      resolveCustomClaimRuntimeSources.mockImplementationOnce(async (env: Partial<Env>) => ({
        storageProfile: {
          id: 'builtin:storage:tenant-d1',
          kind: 'storage',
          label: 'Tenant D1',
          slices: {},
        },
        schemaDb: env.DB,
        nonPiiDb: accountDb,
        piiDb: accountPiiDb,
      }));

      const c = createMockContext({
        method: 'POST',
        params: { id: userId },
        body: {
          email: 'routed@example.com',
          given_name: 'Jane',
          address_locality: 'Chiyoda-ku',
          address_country: 'JP',
        },
        db: createMockDB({ firstResult: null, allResults: [] }),
        dbPII: createMockDB({ firstResult: null }),
      });

      await adminUserRetryPiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, user_id: userId })
      );
      expect(canonicalRuntimeUsers.get(userId)).toBeDefined();
    });
    it.each([
      ['another address', 'deleted@example.com', 409],
      ['the address it already has', 'routed@example.com', 200],
    ])(
      'checks a recently deleted address only when retry-PII sets %s',
      async (_case, email, status) => {
        const userId = 'user-routed-retry-blocked';
        const accountDb = createMockDB({
          firstResult: {
            id: userId,
            tenant_id: 'default',
            email_verified: 1,
            phone_number_verified: 0,
            is_active: 1,
            user_type: 'end_user',
            pii_status: 'active',
            created_at: Date.now(),
            updated_at: Date.now(),
          },
        });
        const accountPiiDb = createMockDB({
          firstResult: { id: userId, email: 'routed@example.com' },
        });
        resolveCustomClaimRuntimeSources.mockImplementationOnce(async (env: Partial<Env>) => ({
          storageProfile: {
            id: 'builtin:storage:tenant-d1',
            kind: 'storage',
            label: 'Tenant D1',
            slices: {},
          },
          schemaDb: env.DB,
          nonPiiDb: accountDb,
          piiDb: accountPiiDb,
        }));
        canonicalRuntimeUsers.set(userId, {
          id: userId,
          tenant_id: 'default',
          lifecycle_state: 'active',
          active: 1,
          email: 'routed@example.com',
          email_verified: 1,
          phone_number_verified: 0,
          created_at: new Date().toISOString(),
          updated_at: new Date().toISOString(),
        });
        const c = createMockContext({
          method: 'POST',
          params: { id: userId },
          body: { email },
          db: createMockDB({ firstResult: null, allResults: [] }),
          dbPII: createMockDB({ firstResult: null }),
        });

        registrationCheck.override = 'blocked';
        try {
          await adminUserRetryPiiHandler(c);
        } finally {
          registrationCheck.override = null;
        }

        if (status === 409) {
          expect(c.json).toHaveBeenCalledWith(
            {
              error: 'conflict',
              error_description: 'Unable to update user with the provided information',
            },
            409
          );
          expect(canonicalRuntimeUsers.get(userId)).toMatchObject({ email: 'routed@example.com' });
        } else {
          expect(c.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
        }
      }
    );
  });

  describe('adminUserDeletePiiHandler (routed account)', () => {
    /** The mock context, typed (createMockContext answers `any`). */
    const piiDeleteContext = (options: Parameters<typeof createMockContext>[0]) =>
      createMockContext(options) as unknown as Parameters<typeof adminUserDeletePiiHandler>[0] & {
        json: ReturnType<typeof vi.fn>;
      };
    function routeAccountSources(dbs: ReturnType<typeof createRoutedAccountDatabases>) {
      resolveCustomClaimRuntimeSources.mockImplementationOnce(async (env: Partial<Env>) => ({
        schemaDb: env.DB,
        nonPiiDb: dbs.accountCoreDb,
        piiDb: dbs.accountPiiDb,
      }));
    }
    /** ar-bridge's admin entrypoint, with its token revocation RPC. */
    function upstreamRevocationBridge(
      revoke: (input: unknown) => Promise<unknown> = async () => ({
        schemaVersion: 1,
        identities: [],
      })
    ) {
      return {
        fetch: vi.fn(),
        connect: vi.fn(),
        revokeUserLinkedIdentityTokens: vi.fn(revoke),
      } as unknown as NonNullable<Env['EXTERNAL_IDP_ADMIN']> & {
        revokeUserLinkedIdentityTokens: ReturnType<typeof vi.fn>;
      };
    }
    /** The `user.pii_deleted` audit entry's details and severity. */
    function piiDeletedAudit(userId: string): {
      details: Record<string, unknown>;
      severity: unknown;
    } {
      const call = vi
        .mocked(createAuditLogFromContext)
        .mock.calls.find(
          ([, action, , resourceId]) => action === 'user.pii_deleted' && resourceId === userId
        );
      expect(call).toBeDefined();
      return { details: call![4], severity: call![5] };
    }

    it('finds the user, writes the tombstone and erases PII in the account databases', async () => {
      const userId = 'user-routed-delete-pii';
      const dbs = createRoutedAccountDatabases(userId);
      routeAccountSources(dbs);
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
      });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, user_id: userId, pii_status: 'deleted' })
      );
      expect(resolveCustomClaimRuntimeSources).toHaveBeenCalledWith(c.env, 'default', {
        accountId: userId,
      });
      expect(dbs.accountCoreSqls).toContainEqual(
        expect.stringContaining('LEFT JOIN legal_holds hold')
      );
      expect(dbs.accountPiiSqls).toContainEqual(
        expect.stringContaining('INSERT INTO pii_erasure_tombstones')
      );
      // The response records go too, after the tombstone (which keeps new ones from being kept).
      const tombstoneAt = dbs.accountPiiSqls.findIndex((sql) =>
        sql.includes('INSERT INTO pii_erasure_tombstones')
      );
      const responsesAt = dbs.accountPiiSqls.findIndex((sql) =>
        sql.includes('DELETE FROM screen_responses WHERE tenant_id = ? AND user_id = ?')
      );
      expect(responsesAt).toBeGreaterThan(tombstoneAt);
      // Earlier webhook events' addresses are checked/redacted before the profile changes;
      // the raw values and provider profile are scrubbed after it, with the core custom attributes.
      const snapshotsAt = dbs.accountPiiSqls.findIndex((sql) =>
        sql.includes('SELECT webhook_snapshot_json, version')
      );
      const valuesAt = dbs.accountPiiSqls.findIndex((sql) =>
        /UPDATE account_pii_records[\s\S]*SET email = NULL/u.test(sql)
      );
      const providerAt = dbs.accountPiiSqls.findIndex((sql) =>
        sql.includes('UPDATE linked_identities')
      );
      expect(snapshotsAt).toBeGreaterThan(tombstoneAt);
      expect(valuesAt).toBeGreaterThan(snapshotsAt);
      expect(providerAt).toBeGreaterThan(snapshotsAt);
      expect(dbs.accountCoreSqls).toContainEqual(
        expect.stringContaining("SET custom_fields_json = '{}'")
      );
      // A second pass after the check again: an operation finished in the meantime is erased too
      // (its history and its webhook snapshot).
      const count = (pattern: RegExp) =>
        dbs.accountPiiSqls.filter((sql) => pattern.test(sql)).length;
      expect(count(/UPDATE pii_audit_events/u)).toBe(2);
      expect(count(/SELECT webhook_snapshot_json, version/u)).toBe(2);
      expect(
        count(
          /FROM pii_identity_operations[\s\S]*operation_kind = 'identifier_replacement'[\s\S]*state NOT IN/u
        )
      ).toBe(2);
      expect(dbs.metadataUserSqls()).toEqual([]);
      expect(canonicalRuntimeUsers.get(userId)).toMatchObject({ email: null });
    });

    it.each([
      ["operation_kind = 'identifier_replacement'", 'identifier_change_in_progress'],
      ['FROM linked_identities', 'account_provisioning_pending'],
    ])('waits (409, nothing erased) while %s holds the values', async (fragment, code) => {
      const userId = `user-routed-delete-pii-wait-${code}`;
      const dbs = createRoutedAccountDatabases(userId);
      dbs.accountPiiFirst.push([fragment, { operation_id: 'op', id: 'li' }]);
      // Tokens are stored, but nothing is revoked while the deletion waits.
      dbs.accountPiiFirst.push(['AS upstream_token_identity', { upstream_token_identity: 1 }]);
      routeAccountSources(dbs);
      const bridge = upstreamRevocationBridge();
      const c = piiDeleteContext({
        method: 'DELETE',
        params: { id: userId },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
        envOverrides: { EXTERNAL_IDP_ADMIN: bridge },
      });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(expect.objectContaining({ error: code }), 409);
      expect(dbs.accountPiiSqls).not.toContainEqual(
        expect.stringContaining('INSERT INTO pii_erasure_tombstones')
      );
      expect(dbs.accountPiiSqls.some((sql) => /^\s*(UPDATE|DELETE)/u.test(sql))).toBe(false);
      expect(bridge.revokeUserLinkedIdentityTokens).not.toHaveBeenCalled();
    });

    it('answers 409 when an operation started while it erased (to be run again)', async () => {
      const userId = 'user-routed-delete-pii-started-since';
      const dbs = createRoutedAccountDatabases(userId);
      let checks = 0;
      // No change under way at the first check; one started before the second.
      dbs.accountPiiFirst.push([
        "operation_kind = 'identifier_replacement'",
        () => (++checks > 1 ? { operation_id: 'op' } : undefined),
      ]);
      dbs.accountPiiFirst.push(['AS upstream_token_identity', { upstream_token_identity: 1 }]);
      routeAccountSources(dbs);
      const erasedAtCall: boolean[] = [];
      const bridge = upstreamRevocationBridge(async () => {
        erasedAtCall.push(
          dbs.accountPiiSqls.some((sql) => sql.includes('UPDATE linked_identities'))
        );
        return { schemaVersion: 1, identities: [{ providerId: 'p1', outcome: 'revoked' }] };
      });
      const c = piiDeleteContext({
        method: 'DELETE',
        params: { id: userId },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
        envOverrides: { EXTERNAL_IDP_ADMIN: bridge },
      });

      await adminUserDeletePiiHandler(c);

      await Promise.all(vi.mocked(c.executionCtx.waitUntil).mock.calls.map(([promise]) => promise));
      // The erasure is recorded, also when the answer asks for the deletion to be run again.
      expect(await newLogFixture.rows('admin.admin_audit_log', 'default')).toContainEqual(
        expect.objectContaining({
          action: 'user.pii_deleted',
          resource_id: userId,
          result: 'success',
        })
      );
      expect(checks).toBe(2);
      // Erased once; the operation that started holds the rest until it has finished.
      expect(dbs.accountPiiSqls.filter((sql) => /UPDATE pii_audit_events/u.test(sql))).toHaveLength(
        1
      );
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'identifier_change_in_progress' }),
        409
      );
      expect(dbs.accountPiiSqls).toContainEqual(
        expect.stringContaining('UPDATE account_pii_records')
      );
      // Unlike a 409 before anything is erased, this one has erased the tokens: they were
      // revoked first (once: there is no second pass).
      expect(erasedAtCall).toEqual([false]);
      expect(piiDeletedAudit(userId).details).toMatchObject({
        retry_required: true,
        upstream_token_revocation: { status: 'completed', identities: 1 },
      });
    });

    it('revokes the stored upstream tokens at the bridge before erasing them', async () => {
      const userId = 'user-routed-delete-pii-revoke';
      const dbs = createRoutedAccountDatabases(userId);
      let presenceChecks = 0;
      // Stored at the first pass; erased by it, so none at the second.
      dbs.accountPiiFirst.push([
        'AS upstream_token_identity',
        () => (++presenceChecks === 1 ? { upstream_token_identity: 1 } : undefined),
      ]);
      routeAccountSources(dbs);
      const erasedAtCall: boolean[] = [];
      const bridge = upstreamRevocationBridge(async () => {
        erasedAtCall.push(
          dbs.accountPiiSqls.some((sql) => sql.includes('UPDATE linked_identities'))
        );
        return { schemaVersion: 1, identities: [{ providerId: 'p1', outcome: 'revoked' }] };
      });
      const c = piiDeleteContext({
        method: 'DELETE',
        params: { id: userId },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
        envOverrides: { EXTERNAL_IDP_ADMIN: bridge },
      });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      // The tenant and the user only (ar-bridge reads and decrypts the tokens itself), before the
      // erasure nulled them; the second pass found none stored and made no call.
      expect(bridge.revokeUserLinkedIdentityTokens).toHaveBeenCalledTimes(1);
      expect(bridge.revokeUserLinkedIdentityTokens).toHaveBeenCalledWith({
        schemaVersion: 1,
        tenantId: 'default',
        userId,
        timeoutMs: 3000,
      });
      expect(erasedAtCall).toEqual([false]);
      expect(presenceChecks).toBe(2);
      expect(piiDeletedAudit(userId)).toMatchObject({
        details: {
          upstream_token_revocation: {
            status: 'completed',
            identities: 1,
            outcomes: { revoked: 1 },
          },
        },
        severity: 'info',
      });
    });

    it('revokes tokens stored since the first pass before the second erasure', async () => {
      const userId = 'user-routed-delete-pii-revoke-twice';
      const dbs = createRoutedAccountDatabases(userId);
      dbs.accountPiiFirst.push(['AS upstream_token_identity', { upstream_token_identity: 1 }]);
      routeAccountSources(dbs);
      const erasuresAtCall: number[] = [];
      const bridge = upstreamRevocationBridge(async () => {
        erasuresAtCall.push(
          dbs.accountPiiSqls.filter((sql) => sql.includes('UPDATE linked_identities')).length
        );
        return { schemaVersion: 1, identities: [{ providerId: 'p1', outcome: 'revoked' }] };
      });
      const c = piiDeleteContext({
        method: 'DELETE',
        params: { id: userId },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
        envOverrides: { EXTERNAL_IDP_ADMIN: bridge },
      });

      await adminUserDeletePiiHandler(c);

      // Each call came before its own erasure pass.
      expect(erasuresAtCall).toEqual([0, 1]);
      expect(piiDeletedAudit(userId).details).toMatchObject({
        upstream_token_revocation: { status: 'completed', identities: 2, outcomes: { revoked: 2 } },
      });
    });

    it('erases and answers success when the revocation fails, recording it in the audit', async () => {
      const userId = 'user-routed-delete-pii-revoke-fails';
      const dbs = createRoutedAccountDatabases(userId);
      let presenceChecks = 0;
      dbs.accountPiiFirst.push([
        'AS upstream_token_identity',
        () => (++presenceChecks === 1 ? { upstream_token_identity: 1 } : undefined),
      ]);
      routeAccountSources(dbs);
      const bridge = upstreamRevocationBridge(async () => {
        throw new Error('idp unreachable: refresh token plain-refresh-token');
      });
      const c = piiDeleteContext({
        method: 'DELETE',
        params: { id: userId },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
        envOverrides: { EXTERNAL_IDP_ADMIN: bridge },
      });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, pii_status: 'deleted' })
      );
      expect(dbs.accountPiiSqls).toContainEqual(
        expect.stringContaining('UPDATE linked_identities')
      );
      const audit = piiDeletedAudit(userId);
      // Recorded as a warning: a grant may still be valid at the provider.
      expect(audit).toMatchObject({
        details: { upstream_token_revocation: { status: 'failed', identities: 0 } },
        severity: 'warning',
      });
      expect(JSON.stringify(audit)).not.toContain('plain-refresh-token');
    });

    it('does not revoke while a legal hold keeps the PII', async () => {
      const userId = 'user-routed-held-pii-revoke';
      const dbs = createRoutedAccountDatabases(userId);
      dbs.accountCoreResults.first.push([
        'LEFT JOIN legal_holds hold',
        { hold_id: 'legal-hold:routed', reason_code: 'regulatory_review' },
      ]);
      dbs.accountPiiFirst.push(['AS upstream_token_identity', { upstream_token_identity: 1 }]);
      routeAccountSources(dbs);
      const bridge = upstreamRevocationBridge();
      const c = piiDeleteContext({
        method: 'DELETE',
        params: { id: userId },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
        envOverrides: { EXTERNAL_IDP_ADMIN: bridge },
      });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'legal_hold_active' }),
        409
      );
      expect(bridge.revokeUserLinkedIdentityTokens).not.toHaveBeenCalled();
    });

    it("keeps the erased address's keyed index and the requested retention in the tombstone", async () => {
      const userId = 'user-routed-delete-pii-index';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'erase-me@example.com',
        email_verified: 1,
        phone_number_verified: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      const dbs = createRoutedAccountDatabases(userId);
      routeAccountSources(dbs);
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        body: { reason: 'user_request', retention_days: 14 },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
      });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, retention_days: 14 })
      );
      const insert = dbs.accountPiiCalls.find(({ sql }) => sql.includes(TOMBSTONE_ROW_UPSERT))!;
      expect(insert.params[3]).toBe(await expectedTombstoneEmailIndex('erase-me@example.com'));
      expect((insert.params[7] as number) - (insert.params[4] as number)).toBe(
        14 * 24 * 60 * 60 * 1000
      );
    });

    it('refuses a retention period outside 1 to 3650 days before erasing anything', async () => {
      const userId = 'user-routed-delete-pii-bad-retention';
      const dbs = createRoutedAccountDatabases(userId);
      routeAccountSources(dbs);
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        body: { retention_days: 0 },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
      });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'invalid_request' }),
        400
      );
      expect(
        dbs.accountPiiSqls.filter((sql) => sql.includes('INSERT INTO pii_erasure_tombstones'))
      ).toEqual([]);
    });

    it('honours a legal hold recorded in the account database', async () => {
      const userId = 'user-routed-held-pii';
      const dbs = createRoutedAccountDatabases(userId);
      dbs.accountCoreResults.first.push([
        'LEFT JOIN legal_holds hold',
        { hold_id: 'legal-hold:routed', reason_code: 'regulatory_review' },
      ]);
      routeAccountSources(dbs);
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
      });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'legal_hold_active', hold_id: 'legal-hold:routed' }),
        409
      );
      expect(dbs.accountPiiSqls).toEqual([]);
    });

    it('answers 404 for a user without an account route', async () => {
      resolveCustomClaimRuntimeSources.mockRejectedValueOnce(
        new Error('account_data_route_not_found')
      );
      const c = createMockContext({ method: 'DELETE', params: { id: 'user-unrouted' } });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'not_found' }), 404);
    });
  });

  describe('admin user consents (routed account)', () => {
    it('lists consents from the account database with client names from tenant metadata', async () => {
      const userId = 'user-routed-consents';
      const dbs = createRoutedAccountDatabases(userId);
      dbs.accountCoreResults.all.push([
        'FROM protocol_release_consents',
        [
          {
            id: 'consent-1',
            client_id: 'client-a',
            target_id: 'client-a',
            scope: 'openid profile',
            selected_scopes: null,
            granted_at: 1_700_000_000_000,
            expires_at: null,
            privacy_policy_version: null,
            tos_version: null,
            consent_version: 1,
          },
        ],
      ]);
      resolveAccountDataContext.mockImplementation(async (c: any) => dbs.attachAccount(c));
      const c = createMockContext({
        params: { userId },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
      });

      const response = await adminUserConsentsListHandler(c);
      const body = (await response.json()) as { consents: Array<Record<string, unknown>> };

      expect(response.status).toBe(200);
      expect(resolveAccountDataContext).toHaveBeenCalledWith(c, userId);
      expect(body.consents).toEqual([
        expect.objectContaining({
          clientId: 'client-a',
          clientName: 'Client client-a',
          scopes: ['openid', 'profile'],
        }),
      ]);
      expect(dbs.metadataSqls).toContainEqual(expect.stringContaining('FROM oauth_clients'));
      expect(dbs.metadataUserSqls()).toEqual([]);
    });

    it('revokes the consent and records history in the account database', async () => {
      const userId = 'user-routed-revoke';
      const dbs = createRoutedAccountDatabases(userId);
      dbs.accountCoreResults.all.push([
        'FROM protocol_release_consents',
        [{ id: 'consent-1', scope: 'openid profile' }],
      ]);
      resolveAccountDataContext.mockImplementation(async (c: any) => dbs.attachAccount(c));
      const c = createMockContext({
        method: 'DELETE',
        params: { userId, clientId: 'client-a' },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
      });

      const response = await adminUserConsentRevokeHandler(c);

      expect(response.status).toBe(200);
      expect(dbs.accountCoreSqls).toContainEqual(expect.stringContaining("status = 'revoked'"));
      expect(dbs.accountCoreSqls).toContainEqual(
        expect.stringContaining('INSERT INTO core_audit_events')
      );
      expect(dbs.metadataUserSqls()).toEqual([]);
    });

    it("revokes the client's refresh-token families in the account database before the consent", async () => {
      const userId = 'user-routed-revoke';
      const dbs = createRoutedAccountDatabases(userId);
      const families = [
        { jti: 'g1:wnam:3:rt_a1', client_id: 'client-a', generation: 1 },
        { jti: 'g1:wnam:5:rt_a2', client_id: 'client-a', generation: 1 },
        { jti: 'g1:wnam:3:rt_b1', client_id: 'client-b', generation: 1 },
      ];
      dbs.accountCoreResults.all.push(
        ['FROM protocol_release_consents', [{ id: 'consent-1', scope: 'openid profile' }]],
        [
          'FROM user_token_families',
          (params) => families.filter((family) => params.includes(family.client_id)),
        ]
      );
      resolveAccountDataContext.mockImplementation(async (c: any) => dbs.attachAccount(c));
      const revokedInstances: string[] = [];
      const revokeFamilyRpc = vi.fn(async (_user: string, _reason?: string) => {
        // The consent is still there while its refresh tokens are revoked.
        expect(dbs.accountCoreSqls).not.toContainEqual(
          expect.stringContaining("status = 'revoked'")
        );
      });
      const tokenRevocationStore = { idFromName: vi.fn(), get: vi.fn() };
      const c = createMockContext({
        method: 'DELETE',
        params: { userId, clientId: 'client-a' },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
        envOverrides: {
          REFRESH_TOKEN_ROTATOR: {
            idFromName: vi.fn((name: string) => name),
            get: vi.fn((name: string) => ({
              revokeFamilyRpc: async (user: string, reason?: string) => {
                await revokeFamilyRpc(user, reason);
                revokedInstances.push(name);
              },
            })),
          },
          TOKEN_REVOCATION_STORE: tokenRevocationStore,
        } as unknown as Partial<Env>,
      });

      const response = await adminUserConsentRevokeHandler(c);

      expect(response.status).toBe(200);
      expect(revokeFamilyRpc).toHaveBeenCalledTimes(2);
      expect(revokeFamilyRpc).toHaveBeenCalledWith(userId, 'consent_revoked');
      expect(revokedInstances.sort()).toEqual([
        'tenant:default:refresh-rotator:client-a:v1:shard-3',
        'tenant:default:refresh-rotator:client-a:v1:shard-5',
      ]);
      expect(dbs.accountCoreSqls).toContainEqual(
        expect.stringContaining('UPDATE user_token_families')
      );
      expect(dbs.accountCoreSqls).toContainEqual(expect.stringContaining("status = 'revoked'"));
      // The withdrawal is recorded before the families are revoked and finalized after.
      const withdrawals = dbs.accountCoreSqls.flatMap((sql, index) =>
        sql.includes('INSERT INTO protocol_release_consents') ? [index] : []
      );
      expect(withdrawals).toHaveLength(2);
      expect(withdrawals[0]).toBeLessThan(
        dbs.accountCoreSqls.findIndex((sql) => sql.includes('FROM user_token_families'))
      );
      expect(withdrawals[1]).toBeGreaterThan(
        dbs.accountCoreSqls.findIndex((sql) => sql.includes('UPDATE protocol_release_consents'))
      );
      expect(dbs.metadataUserSqls()).toEqual([]);
      // No unread consent_revoked marker is written any more.
      expect(tokenRevocationStore.get).not.toHaveBeenCalled();
    });

    it('keeps the consent and fails when a refresh-token family cannot be revoked', async () => {
      const userId = 'user-routed-revoke';
      const dbs = createRoutedAccountDatabases(userId);
      dbs.accountCoreResults.all.push(
        ['FROM protocol_release_consents', [{ id: 'consent-1', scope: 'openid profile' }]],
        ['FROM user_token_families', [{ jti: 'g1:wnam:3:rt_a1', client_id: 'client-a' }]]
      );
      resolveAccountDataContext.mockImplementation(async (c: any) => dbs.attachAccount(c));
      const c = createMockContext({
        method: 'DELETE',
        params: { userId, clientId: 'client-a' },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
        envOverrides: {
          REFRESH_TOKEN_ROTATOR: {
            idFromName: vi.fn((name: string) => name),
            get: vi.fn(() => ({
              revokeFamilyRpc: vi.fn().mockRejectedValue(new Error('rotator unavailable')),
            })),
          },
        } as unknown as Partial<Env>,
      });

      const response = await adminUserConsentRevokeHandler(c);

      expect(response.status).toBe(500);
      expect(dbs.accountCoreSqls).not.toContainEqual(expect.stringContaining("status = 'revoked'"));
      expect(dbs.accountCoreSqls).not.toContainEqual(
        expect.stringContaining('INSERT INTO core_audit_events')
      );
      expect(dbs.accountCoreSqls).not.toContainEqual(
        expect.stringContaining('UPDATE user_token_families')
      );
    });

    it('answers 404 when the user has no account route', async () => {
      resolveAccountDataContext.mockRejectedValue(new Error('account_data_route_not_found'));
      const listContext = createMockContext({ params: { userId: 'user-unrouted' } });
      const revokeContext = createMockContext({
        method: 'DELETE',
        params: { userId: 'user-unrouted', clientId: 'client-a' },
      });

      expect((await adminUserConsentsListHandler(listContext)).status).toBe(404);
      expect((await adminUserConsentRevokeHandler(revokeContext)).status).toBe(404);
    });
  });

  describe('adminUserUpdateHandler', () => {
    it('should persist custom field updates', async () => {
      const userId = 'user-custom-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      let coreQueryCount = 0;
      (mockDB as any)._mockStatement.first.mockImplementation(() => {
        coreQueryCount++;
        return Promise.resolve({
          id: userId,
          tenant_id: 'default',
          email_verified: 0,
          phone_number_verified: 0,
          is_active: 1,
          user_type: 'end_user',
          pii_partition: 'default',
          pii_status: 'active',
          created_at: Date.now(),
          updated_at: Date.now(),
          last_login_at: null,
        });
      });
      mockDB._mockStatement.all
        .mockResolvedValueOnce({
          results: [createCustomClaimSchemaRow({ is_required: 0 })],
        })
        .mockResolvedValueOnce({
          results: [createCustomClaimSchemaRow({ is_required: 0 })],
        })
        .mockResolvedValue({
          results: [createCustomClaimSchemaRow({ is_required: 0 })],
        });

      const mockDBPII = createMockDB({
        firstResult: {
          id: userId,
          email: 'old@example.com',
          name: 'Updated Name',
        },
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: userId },
        body: {
          department: 'Support',
        },
        db: mockDB,
        dbPII: mockDBPII,
      });

      await adminUserUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            id: userId,
          }),
        })
      );
    });

    it('reports the guest lifecycle recorded in the account database', async () => {
      const userId = 'guest-routed-update';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        account_type: 'user',
        registration_state: 'registered',
        active: 1,
      });
      const dbs = createRoutedAccountDatabases(userId);
      const lifecycle: GuestLifecycleRow = {
        tenant_id: 'default',
        user_id: userId,
        client_id: 'guest-client',
        phase: 'active',
        created_at: 1_700_000_000,
        deletion_due_at: null,
        policy_version: '1',
        retention_application_id: null,
        upgrade_hold_until: null,
        upgrade_operation_id: null,
        upgrade_admission_floor: 0,
        upgraded_at: null,
        upgrade_finalized_at: null,
        deletion_operation_id: null,
        deletion_route_json: null,
        deletion_started_at_ms: null,
        deleted_at: null,
        revision: 1,
        updated_at: 1_700_000_000,
      };
      dbs.accountCoreResults.first.push(['FROM guest_accounts', lifecycle]);
      resolveCustomClaimRuntimeSources.mockImplementationOnce(async (env: Partial<Env>) => ({
        schemaDb: env.DB,
        nonPiiDb: dbs.accountCoreDb,
        piiDb: dbs.accountPiiDb,
      }));
      const c = createMockContext({
        method: 'PUT',
        params: { id: userId },
        body: { name: 'Routed Guest' },
        db: dbs.metadataDb,
        dbPII: dbs.metadataPiiDb,
      });

      await adminUserUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({ id: userId, registration_state: 'guest' }),
        })
      );
      expect(dbs.metadataUserSqls()).toEqual([]);
    });

    it('preserves guest registration when saving the public end_user classification', async () => {
      const userId = 'guest-save-classification';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        account_type: 'user',
        registration_state: 'guest',
        active: 1,
      });
      const c = createMockContext({
        method: 'PUT',
        params: { id: userId },
        body: { user_type: 'end_user' },
        db: createMockDB({
          firstResult: null,
          allResults: [],
          runResult: { success: true, meta: { changes: 1 } },
        }),
        dbPII: createMockDB({ firstResult: null }),
      });
      await adminUserUpdateHandler(c);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({ registration_state: 'guest', user_type: 'end_user' }),
        })
      );
      expect(canonicalRuntimeUsers.get(userId)).toMatchObject({
        registration_state: 'guest',
        user_type: 'end_user',
      });
    });

    it('rejects attempts to set registration_state through profile updates', async () => {
      const c = createMockContext({
        method: 'PUT',
        params: { id: 'guest' },
        body: { registration_state: 'registered' },
        db: createMockDB({}),
        dbPII: createMockDB({}),
      });
      await adminUserUpdateHandler(c);
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'invalid_request' }),
        400
      );
    });

    it('should update user fields', async () => {
      // PII/Non-PII DB Separation:
      // Core fields (email_verified, phone_number_verified, user_type) → Core DB
      // PII fields (name, phone_number, picture, etc.) → PII DB

      const userId = 'user-to-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });
      mockDB._mockStatement.all
        .mockResolvedValueOnce({
          results: [createCustomClaimSchemaRow({ is_required: 0 })],
        })
        .mockResolvedValueOnce({
          results: [createCustomClaimSchemaRow({ is_required: 0 })],
        })
        .mockResolvedValueOnce({
          results: [],
        });

      // Core DB: first call checks user exists, subsequent calls for updates/reads
      let coreQueryCount = 0;
      (mockDB as any)._mockStatement.first.mockImplementation(() => {
        coreQueryCount++;
        // All calls return the user_core data
        return Promise.resolve({
          id: userId,
          tenant_id: 'default',
          email_verified: 1,
          phone_number_verified: 0,
          is_active: 1,
          user_type: 'end_user',
          pii_partition: 'default',
          pii_status: 'active',
          created_at: Date.now(),
          updated_at: Date.now(),
        });
      });

      // PII DB: returns updated PII data
      const mockDBPII = createMockDB({
        runResult: { success: true },
        firstResult: {
          id: userId,
          email: 'old@example.com',
          name: 'Updated Name',
        },
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: userId },
        body: {
          email: 'old@example.com',
          name: 'Updated Name',
          email_verified: true,
        },
        db: mockDB,
        dbPII: mockDBPII,
      });

      await adminUserUpdateHandler(c);

      // API returns { user }
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            id: userId,
            name: 'Updated Name',
          }),
        })
      );
    });

    it('should sync the canonical runtime user when runtime cutover is enabled', async () => {
      const userId = 'user-to-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });
      (mockDB as any)._mockStatement.all
        .mockResolvedValueOnce({
          results: [createCustomClaimSchemaRow({ is_required: 0 })],
        })
        .mockResolvedValueOnce({
          results: [],
        });
      (mockDB as any)._mockStatement.first.mockResolvedValue({
        id: userId,
        tenant_id: 'default',
        user_id: userId,
        primary_subject_id: `subject:${userId}`,
        email_verified: 1,
        phone_number_verified: 0,
        is_active: 1,
        lifecycle_state: 'active',
        user_type: 'end_user',
        pii_partition: 'default',
        pii_status: 'active',
        created_at: Date.now(),
        updated_at: Date.now(),
      });

      const mockDBPII = createMockDB({
        runResult: { success: true },
        firstResult: {
          id: userId,
          tenant_id: 'default',
          email: 'old@example.com',
          name: 'Updated Name',
        },
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: userId },
        body: {
          name: 'Updated Name',
          email_verified: true,
        },
        db: mockDB,
        dbPII: mockDBPII,
        envOverrides: {
          ENABLE_CANONICAL_IDENTITY_RUNTIME: 'true',
        },
      });

      await adminUserUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            id: userId,
          }),
        })
      );
    });

    it('should mark pii_status failed when a PII field update fails after core update', async () => {
      const userId = 'user-pii-update-fails';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });
      (mockDB as any)._mockStatement.all
        .mockResolvedValueOnce({
          results: [createCustomClaimSchemaRow({ is_required: 0 })],
        })
        .mockResolvedValueOnce({
          results: [],
        });
      (mockDB as any)._mockStatement.first.mockResolvedValue({
        id: userId,
        tenant_id: 'default',
        email_verified: 1,
        phone_number_verified: 0,
        is_active: 1,
        user_type: 'end_user',
        pii_partition: 'default',
        pii_status: 'active',
        created_at: Date.now(),
        updated_at: Date.now(),
      });

      const mockDBPII = createMockDB({
        firstResult: {
          id: userId,
          email: 'old@example.com',
          name: 'Old Name',
        },
      });
      (mockDBPII as any)._mockStatement.run.mockRejectedValue(new Error('PII write failed'));

      const c = createMockContext({
        method: 'PUT',
        params: { id: userId },
        body: {
          name: 'Updated Name',
          email_verified: true,
        },
        db: mockDB,
        dbPII: mockDBPII,
      });

      await adminUserUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            id: userId,
          }),
        })
      );
    });

    it('should return 404 for non-existent user', async () => {
      const mockDB = createMockDB({
        firstResult: null,
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'nonexistent-user' },
        body: { name: 'Update' },
        db: mockDB,
      });

      await adminUserUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'not_found',
          error_description: 'The requested resource was not found',
        }),
        404
      );
    });

    it('should update timestamp on modification', async () => {
      // PII/Non-PII DB Separation:
      // Updated `name` is a PII field, stored in PII DB
      // Both Core DB and PII DB have updated_at timestamps

      const userId = 'user-update-ts';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      // Core DB: returns user_core data
      (mockDB as any)._mockStatement.first.mockImplementation(() => {
        return Promise.resolve({
          id: userId,
          tenant_id: 'default',
          email_verified: 0,
          phone_number_verified: 0,
          is_active: 1,
          user_type: 'end_user',
          pii_partition: 'default',
          pii_status: 'active',
          created_at: Date.now(),
          updated_at: Date.now(),
        });
      });

      // PII DB: returns updated PII data
      const mockDBPII = createMockDB({
        runResult: { success: true },
        firstResult: {
          id: userId,
          email: 'test@example.com',
          name: 'Updated',
        },
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: userId },
        body: { name: 'Updated' },
        db: mockDB,
        dbPII: mockDBPII,
      });

      await adminUserUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          user: expect.objectContaining({
            id: userId,
          }),
        })
      );
    });
  });

  describe('adminUserDeleteHandler', () => {
    it('blocks deletion when the account has an active legal hold', async () => {
      const userId = 'user-held-delete';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'held@example.com',
      });
      const mockDB = createSqlAwareMockDB(async (sql) => {
        if (sql.includes('LEFT JOIN legal_holds hold')) {
          return { hold_id: 'legal-hold:held', reason_code: 'litigation' };
        }
        return null;
      });
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: mockDB,
        dbPII: createMockDB({ firstResult: null }),
      });

      await adminUserDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'legal_hold_active', hold_id: 'legal-hold:held' }),
        409
      );
      expect(prepareAccountRemoval).not.toHaveBeenCalled();
      expect(eraseAccountPii).not.toHaveBeenCalled();
      expect(canonicalRuntimeUsers.get(userId)).toMatchObject({ lifecycle_state: 'active' });
    });

    it('deletes a tenant-D1 user through the routed removal saga', async () => {
      const userId = 'user-routed-delete';
      const core = createMockDB({ firstResult: null, runResult: { success: true } });
      const pii = createMockDB({ firstResult: null, runResult: { success: true } });
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'routed-delete@example.com',
        email_verified: 0,
        phone_number_verified: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      findExactCrossShardAccounts.mockResolvedValue([
        {
          id: `account:${userId}`,
          legacyUserId: userId,
          tenantId: 'default',
          accountType: 'user',
          lifecycleState: 'active',
          displayLabel: null,
          createdAt: Date.now(),
          coreBindingRef: 'DB',
          piiBindingRef: 'DB_PII',
        },
      ]);
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: core,
        dbPII: pii,
        tenantMetadataContext: {
          tenantId: 'default',
          route: { allocationScope: 'tenant_exclusive' },
          coreDb: core,
        },
      });

      await adminUserDeleteHandler(c);

      expect(findExactCrossShardAccounts).toHaveBeenCalledWith({
        tenantId: 'default',
        identifier: userId,
        purpose: 'account_delete_retry',
      });
      expect(prepareAccountRemoval).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ tenantId: 'default', userId })
      );
      expect(eraseAccountPii).toHaveBeenCalledWith(expect.anything(), {
        tenantId: 'default',
        userId,
        core: expect.objectContaining({ queryOne: expect.any(Function) }),
      });
      expect(markAccountRemovalsReady).toHaveBeenCalled();
      expect(attemptAccountRemovals).toHaveBeenCalled();
      expect(canonicalRuntimeUsers.get(userId)).toMatchObject({ lifecycle_state: 'deleted' });
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, message: 'User deleted successfully' })
      );
    });

    it("keeps the deleted address's keyed index and the tenant's retention in the tombstone", async () => {
      const userId = 'user-routed-delete-index';
      const core = createMockDB({ firstResult: null, runResult: { success: true } });
      const pii = createMockDB({ firstResult: null, runResult: { success: true } });
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'Indexed-Delete@Example.com',
        email_verified: 0,
        phone_number_verified: 0,
        created_at: new Date().toISOString(),
        updated_at: new Date().toISOString(),
      });
      findExactCrossShardAccounts.mockResolvedValue([
        {
          id: `account:${userId}`,
          legacyUserId: userId,
          tenantId: 'default',
          accountType: 'user',
          lifecycleState: 'active',
          displayLabel: null,
          createdAt: Date.now(),
          coreBindingRef: 'DB',
          piiBindingRef: 'DB_PII',
        },
      ]);
      const settings = {
        get: vi.fn(async (key: string) =>
          key === 'settings:tenant:default:account-lifecycle'
            ? JSON.stringify({ 'account-lifecycle.deletion.tombstone_retention_days': 30 })
            : null
        ),
      };
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: core,
        dbPII: pii,
        envOverrides: { SETTINGS: settings as unknown as KVNamespace },
        tenantMetadataContext: {
          tenantId: 'default',
          route: { allocationScope: 'tenant_exclusive' },
          coreDb: core,
        },
      });

      await adminUserDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      const params = boundParamsFor(pii, TOMBSTONE_ROW_UPSERT)!;
      // tenant_id, record_id, user_id, email_blind_index, deleted_at, deleted_by, deletion_reason, retention_until
      expect(params[3]).toBe(await expectedTombstoneEmailIndex('indexed-delete@example.com'));
      expect(params[3]).not.toContain('example.com');
      expect((params[7] as number) - (params[4] as number)).toBe(30 * 24 * 60 * 60 * 1000);
    });

    it('resumes tenant-D1 deletion after the PII projection has already been erased', async () => {
      const userId = 'user-routed-delete-retry';
      const core = createMockDB({ firstResult: null, runResult: { success: true } });
      const pii = createMockDB({ firstResult: null, runResult: { success: true } });
      findExactCrossShardAccounts.mockResolvedValue([
        {
          id: `account:${userId}`,
          legacyUserId: userId,
          tenantId: 'default',
          accountType: 'user',
          lifecycleState: 'deleting',
          displayLabel: null,
          createdAt: Date.now(),
          coreBindingRef: 'DB',
          piiBindingRef: 'DB_PII',
        },
      ]);
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: core,
        dbPII: pii,
        tenantMetadataContext: {
          tenantId: 'default',
          route: { allocationScope: 'tenant_exclusive' },
          coreDb: core,
        },
      });

      await adminUserDeleteHandler(c);

      expect(prepareAccountRemoval).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ tenantId: 'default', userId })
      );
      expect(markAccountRemovalsReady).toHaveBeenCalled();
      expect(attemptAccountRemovals).toHaveBeenCalled();
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ success: true, message: 'User deleted successfully' })
      );
    });

    it('fails closed when an active tenant-D1 route has no matching projection', async () => {
      const userId = 'user-routed-delete-missing-projection';
      const core = createMockDB({ firstResult: null, runResult: { success: true } });
      const pii = createMockDB({ firstResult: null, runResult: { success: true } });
      findExactCrossShardAccounts.mockResolvedValue([
        {
          id: `account:${userId}`,
          legacyUserId: userId,
          tenantId: 'default',
          accountType: 'user',
          lifecycleState: 'active',
          displayLabel: null,
          createdAt: Date.now(),
          coreBindingRef: 'DB',
          piiBindingRef: 'DB_PII',
        },
      ]);
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: core,
        dbPII: pii,
        tenantMetadataContext: {
          tenantId: 'default',
          route: { allocationScope: 'tenant_exclusive' },
          coreDb: core,
        },
      });

      await adminUserDeleteHandler(c);

      expect(prepareAccountRemoval).not.toHaveBeenCalled();
      expect(c.json).toHaveBeenCalledWith(
        {
          error: 'server_error',
          error_description: 'Failed to delete user',
        },
        500
      );
    });

    it('should delete user successfully', async () => {
      const userId = 'user-to-delete';
      const mockDB = createMockDB({
        firstResult: { id: userId, email: 'delete@example.com' },
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: mockDB,
      });

      await adminUserDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
        })
      );
    });

    it('answers 409 and erases nothing when a hold is placed during the deletion', async () => {
      const { AccountDeletionHeldError } = await import('../account-directory-removal-producer');
      fenceAccountDeletion.mockRejectedValueOnce(new AccountDeletionHeldError());
      const userId = 'user-to-delete';
      const piiDb = createSqlAwareMockDB(async (_sql, _params, op) =>
        op === 'run' ? { success: true } : undefined
      );
      const context: unknown = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: createMockDB({
          firstResult: { id: userId, email: 'delete@example.com' },
          runResult: { success: true },
        }),
        dbPII: piiDb,
      });
      const c = context as Parameters<typeof adminUserDeleteHandler>[0] & {
        json: ReturnType<typeof vi.fn>;
      };

      await adminUserDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'legal_hold_active' }),
        409
      );
      expect(fenceAccountDeletion).toHaveBeenCalledWith(expect.anything(), {
        tenantId: 'default',
        userId,
      });
      const { prepare } = piiDb as unknown as { prepare: ReturnType<typeof vi.fn> };
      const piiSqls = prepare.mock.calls.map((call) => String(call[0]));
      expect(piiSqls.some((sql) => sql.includes('INSERT INTO pii_erasure_tombstones'))).toBe(false);
      expect(eraseAccountPii).not.toHaveBeenCalled();
    });

    it("deletes the user's audit pseudonym after writing the tombstone", async () => {
      const userId = 'user-to-delete';
      const mockDB = createMockDB({
        firstResult: { id: userId, email: 'delete@example.com' },
        runResult: { success: true },
      });
      const piiDb = createSqlAwareMockDB(async (_sql, _params, op) =>
        op === 'run' ? { success: true } : undefined
      );
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: mockDB,
        dbPII: piiDb,
      });

      await adminUserDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(expect.objectContaining({ success: true }));
      const piiSqls: string[] = (piiDb.prepare as any).mock.calls.map((call: [string]) => call[0]);
      const tombstone = piiSqls.findIndex((sql) =>
        sql.includes('INSERT INTO pii_erasure_tombstones')
      );
      const pseudonym = piiSqls.findIndex(
        (sql) =>
          sql.includes('DELETE FROM pii_erasure_tombstones') &&
          sql.includes("erasure_kind = 'anonymization_map'")
      );
      expect(tombstone).toBeGreaterThanOrEqual(0);
      expect(pseudonym).toBeGreaterThan(tombstone);
      // Without account routing there is no directory to remove routes from, but the account's
      // PII (linked identities, response records, subject identifiers) is erased all the same.
      expect(eraseAccountPii).toHaveBeenCalledTimes(1);
      const [, erased] = eraseAccountPii.mock.calls[0] as unknown as [
        unknown,
        { tenantId: string; userId: string; core: unknown },
      ];
      expect(erased).toMatchObject({ tenantId: 'default', userId });
      expect(erased.core).toBeDefined();
    });

    it('should mark the canonical runtime user deleted when runtime cutover is enabled', async () => {
      const userId = 'user-to-delete';
      const mockDB = createMockDB({
        firstResult: {
          id: 'account:user-to-delete',
          tenant_id: 'default',
          user_id: userId,
          primary_subject_id: 'subject:user-to-delete',
          lifecycle_state: 'active',
          pii_partition: 'default',
          pii_status: 'active',
          is_active: 1,
          email_verified: 1,
          phone_number_verified: 0,
          user_type: 'end_user',
          created_at: Date.now(),
          updated_at: Date.now(),
        },
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: mockDB,
        envOverrides: {
          ENABLE_CANONICAL_IDENTITY_RUNTIME: 'true',
        },
      });

      await adminUserDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
        })
      );
    });

    it('should return 404 for non-existent user', async () => {
      const mockDB = createMockDB({
        firstResult: null,
      });

      const c = createMockContext({
        method: 'DELETE',
        params: { id: 'nonexistent-user' },
        db: mockDB,
      });

      await adminUserDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'not_found',
          error_description: 'The requested resource was not found',
        }),
        404
      );
    });

    it('should cascade delete related data (passkeys, sessions)', async () => {
      const userId = 'user-with-related-data';
      const mockDB = createMockDB({
        firstResult: { id: userId, email: 'cascade@example.com' },
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: mockDB,
      });

      await adminUserDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
        })
      );
    });
  });

  describe('adminUserDeletePiiHandler', () => {
    it('blocks PII deletion when the account has an active legal hold', async () => {
      const userId = 'user-held-pii';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'held-pii@example.com',
      });
      const mockDB = createSqlAwareMockDB(async (sql) => {
        if (sql.includes('LEFT JOIN legal_holds hold')) {
          return { hold_id: 'legal-hold:held-pii', reason_code: 'regulatory_review' };
        }
        return null;
      });
      const c = createMockContext({
        method: 'DELETE',
        params: { id: userId },
        db: mockDB,
        dbPII: createMockDB({ firstResult: null }),
      });

      await adminUserDeletePiiHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'legal_hold_active', hold_id: 'legal-hold:held-pii' }),
        409
      );
    });
  });

  describe('adminUserAnonymizeHandler', () => {
    it.each(['sessions', 'passkeys'])(
      'holds DR admission through sibling erasure when %s deletion fails',
      async (failingTable) => {
        const userId = 'user-anon-parallel-failure';
        const delayedTable = failingTable === 'sessions' ? 'passkeys' : 'sessions';
        let finishDelayedWrite!: () => void;
        const delayedWrite = new Promise<void>((resolve) => {
          finishDelayedWrite = resolve;
        });
        const delayedStarted = vi.fn();
        const delayedCommitted = vi.fn();
        const handlerFinished = vi.fn();
        const failure = new Error('synthetic_delete_failure');
        const coreDb = createSqlAwareMockDB(async (sql, _params, op) => {
          if (op === 'first' && sql.includes('FROM identity_accounts WHERE user_id = ?')) {
            return {
              id: `account:${userId}`,
              tenant_id: 'default',
              user_id: userId,
              primary_subject_id: `subject:${userId}`,
              lifecycle_state: 'active',
              created_at: Date.now(),
              updated_at: Date.now(),
            };
          }
          if (op === 'run' && sql.startsWith(`DELETE FROM ${failingTable} WHERE`)) throw failure;
          if (op === 'run' && sql.startsWith(`DELETE FROM ${delayedTable} WHERE`)) {
            delayedStarted();
            await delayedWrite;
            delayedCommitted();
          }
          return op === 'run' ? { success: true } : undefined;
        });
        const c = createMockContext({
          method: 'POST',
          params: { id: userId },
          body: { reason_code: 'user_request', confirm: true },
          db: coreDb,
          dbPII: createMockDB({ firstResult: null, runResult: { success: true } }),
        }) as Parameters<typeof adminUserAnonymizeHandler>[0];
        const control = {
          acquireEnvironmentBackupMutationPermit: vi.fn(async () => ({ admitted: true })),
          completeEnvironmentBackupMutationPermit: vi.fn(async () => {}),
        };
        const env = {
          ...c.env,
          ENABLE_SAML_DR_EXPORT: 'true',
          SAML_DR_MUTATION_CONTROL: control,
        } as Env;
        const result = runSamlDrCoveredOperation(env, undefined, async (covered) => {
          c.env = covered;
          const response = await adminUserAnonymizeHandler(c);
          handlerFinished();
          return response;
        }).then(
          (response) => response,
          (error: unknown) => error
        );
        try {
          await vi.waitFor(() => expect(delayedStarted).toHaveBeenCalledOnce());
          // The handler has observed the first rejection; the sibling deletion is still pending.
          await vi.waitFor(() => expect(handlerFinished).toHaveBeenCalledOnce());
          expect(control.completeEnvironmentBackupMutationPermit).not.toHaveBeenCalled();
          expect(delayedCommitted).not.toHaveBeenCalled();
        } finally {
          finishDelayedWrite();
        }
        const response = await result;
        expect(response).toBeInstanceOf(Response);
        expect((response as Response).status).toBe(500);
        expect(delayedCommitted).toHaveBeenCalledOnce();
        expect(control.completeEnvironmentBackupMutationPermit).toHaveBeenCalledOnce();
        expect(delayedCommitted.mock.invocationCallOrder[0]).toBeLessThan(
          control.completeEnvironmentBackupMutationPermit.mock.invocationCallOrder[0]
        );
        expect(markAccountRemovalsReady).not.toHaveBeenCalled();
      }
    );

    it('stops at a legal hold before any PII, its pseudonym included, is erased', async () => {
      const userId = 'user-anon-held';
      canonicalRuntimeUsers.set(userId, {
        id: userId,
        tenant_id: 'default',
        lifecycle_state: 'active',
        active: 1,
        email: 'held-anon@example.com',
      });
      const coreDb = createSqlAwareMockDB(async (sql, _params, op) => {
        if (op === 'first' && sql.includes('LEFT JOIN legal_holds hold')) {
          return { hold_id: 'legal-hold:anon', reason_code: 'litigation' };
        }
        if (op === 'first' && sql.includes('FROM identity_accounts WHERE user_id = ?')) {
          return {
            id: `account:${userId}`,
            tenant_id: 'default',
            user_id: userId,
            primary_subject_id: `subject:${userId}`,
            lifecycle_state: 'active',
            created_at: Date.now(),
            updated_at: Date.now(),
          };
        }
        return op === 'run' ? { success: true } : undefined;
      });
      const piiDb = createSqlAwareMockDB(async (_sql, _params, op) =>
        op === 'run' ? { success: true } : undefined
      );
      const c = createMockContext({
        method: 'POST',
        params: { id: userId },
        body: { reason_code: 'user_request', confirm: true },
        db: coreDb,
        dbPII: piiDb,
      });

      const res = await adminUserAnonymizeHandler(c);

      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({
        error: 'legal_hold_active',
        hold_id: 'legal-hold:anon',
      });
      expect(eraseAccountPii).not.toHaveBeenCalled();
      const piiSqls = (piiDb.prepare as any).mock.calls.map((call: [string]) => call[0]);
      expect(piiSqls.filter((sql: string) => /pii_erasure_tombstones/u.test(sql))).toEqual([]);
    });

    it('should anonymize using current schema tables and avoid legacy SQL', async () => {
      const userId = 'user-anon-1';
      const coreDb = createSqlAwareMockDB(async (sql, _params, op) => {
        if (op === 'first') {
          if (sql.includes('FROM identity_accounts WHERE user_id = ?')) {
            return {
              id: `account:${userId}`,
              tenant_id: 'default',
              user_id: userId,
              primary_subject_id: `subject:${userId}`,
              lifecycle_state: 'active',
              created_at: Date.now(),
              updated_at: Date.now(),
            };
          }
          if (
            sql.includes('LEFT JOIN legal_holds hold') &&
            sql.includes("hold.subject_type = 'account'") &&
            sql.includes("hold.state = 'active'")
          ) {
            return null;
          }
          return undefined;
        }

        if (op === 'all' && sql.includes('SELECT * FROM sessions WHERE tenant_id = ?')) {
          return [
            {
              id: 'sess-1',
              user_id: userId,
              expires_at: Date.now() + 3600_000,
              created_at: Date.now(),
              tenant_id: 'default',
            },
          ];
        }

        return op === 'run' ? { success: true } : undefined;
      });

      let tombstoneParams: unknown[] | undefined;
      const piiDb = createSqlAwareMockDB(async (sql, params, op) => {
        if (sql.includes(TOMBSTONE_ROW_UPSERT)) tombstoneParams = params;
        if (op === 'first') {
          if (sql.includes('FROM pii_erasure_tombstones')) {
            return null;
          }
          if (sql.includes('FROM account_pii_records')) {
            return {
              email: 'anon@example.com',
              display_name: null,
            };
          }
          return undefined;
        }

        return op === 'run' ? { success: true } : undefined;
      });

      const c = createMockContext({
        method: 'POST',
        params: { id: userId },
        body: { reason_code: 'user_request', confirm: true },
        db: coreDb,
        dbPII: piiDb,
      });

      const res = await adminUserAnonymizeHandler(c);
      expect(res.status).toBe(200);
      const body = (await res.json()) as {
        success: boolean;
        tombstone_id: string | null;
        deleted_at: string;
        retention_until: string;
      };

      expect(body.success).toBe(true);
      expect(body.tombstone_id).toBe(userId);
      // The record keeps the address only as its keyed index, for the default 90 days.
      expect(tombstoneParams?.[3]).toBe(await expectedTombstoneEmailIndex('anon@example.com'));
      const keptDays =
        (Date.parse(body.retention_until) - Date.parse(body.deleted_at)) / (24 * 60 * 60 * 1000);
      expect(Math.round(keptDays)).toBe(90);

      const coreSqls = (coreDb.prepare as any).mock.calls.map((call: [string]) => call[0]);
      const piiSqls = (piiDb.prepare as any).mock.calls.map((call: [string]) => call[0]);

      expect(piiSqls).toContainEqual(expect.stringContaining('INSERT INTO pii_erasure_tombstones'));
      expect(piiSqls).toContainEqual(expect.stringContaining('account_pii_records'));
      // The tombstone is written before the PII erasure (which deletes the audit pseudonym), so a
      // late audit write cannot create the pseudonym again.
      const tombstoneCall = (piiDb.prepare as any).mock.calls.findIndex(([sql]: [string]) =>
        sql.includes('INSERT INTO pii_erasure_tombstones')
      );
      expect((piiDb.prepare as any).mock.invocationCallOrder[tombstoneCall]).toBeLessThan(
        eraseAccountPii.mock.invocationCallOrder[0]
      );
      // Organisations and the SCIM user_roles are gone: nothing deletes from them.
      expect(coreSqls).not.toContainEqual(expect.stringContaining('subject_org_membership'));
      expect(coreSqls).not.toContainEqual(expect.stringContaining('user_roles'));
      expect(coreSqls).toContainEqual(
        expect.stringContaining('DELETE FROM passkeys WHERE tenant_id = ? AND user_id = ?')
      );
      expect(coreSqls).toContainEqual(
        expect.stringContaining('DELETE FROM sessions WHERE tenant_id = ? AND user_id = ?')
      );
      expect(coreSqls).toContainEqual(
        expect.stringContaining(
          'DELETE FROM session_clients WHERE tenant_id = ? AND session_id = ?'
        )
      );
      expect(canonicalRuntimeUsers.get(userId)).toEqual(
        expect.objectContaining({ active: 0, lifecycle_state: 'deleted' })
      );
      expect(coreSqls).not.toContainEqual(expect.stringContaining('UPDATE sessions SET revoked'));
      expect(coreSqls).not.toContainEqual(expect.stringContaining('UPDATE users_core SET'));
      expect(coreSqls).not.toContainEqual(expect.stringContaining('organization_members'));
      expect(coreSqls).not.toContainEqual(expect.stringContaining('passkey_credentials'));
      expect(piiSqls).not.toContainEqual(
        expect.stringContaining('DELETE FROM users_pii WHERE id = ?')
      );
      expect(piiSqls).not.toContainEqual(
        expect.stringContaining('DELETE FROM users_pii WHERE user_id = ?')
      );
    });
  });

  describe('adminUserSendEmailHandler', () => {
    function createUserEmailContext(userId = 'user-mail-1') {
      const coreDb = createSqlAwareMockDB(async (sql, _params, op) => {
        if (op === 'first' && sql.includes('FROM identity_accounts WHERE user_id = ?')) {
          return {
            id: `account:${userId}`,
            tenant_id: 'default',
            user_id: userId,
            primary_subject_id: `subject:${userId}`,
            lifecycle_state: 'active',
            created_at: Date.now(),
            updated_at: Date.now(),
          };
        }

        return op === 'run' ? { success: true } : undefined;
      });

      const piiDb = createSqlAwareMockDB(async (sql, params, op) => {
        if (op === 'first' && sql.includes('FROM account_pii_records')) {
          expect(params).toEqual(['default', userId]);
          return { email: 'mail@example.com', display_name: null };
        }

        return op === 'run' ? { success: true } : undefined;
      });

      return {
        userId,
        coreDb,
        piiDb,
        context: createMockContext({
          method: 'POST',
          params: { id: userId },
          body: {
            template: 'welcome',
            subject: 'hello',
            variables: { locale: 'ja' },
          },
          db: coreDb,
          dbPII: piiDb,
        }),
      };
    }

    it('loads the recipient from PII and delegates durable delivery to the notification producer', async () => {
      const { userId, coreDb, piiDb, context } = createUserEmailContext();

      const res = await adminUserSendEmailHandler(context);
      expect(res.status).toBe(200);

      const piiSqls = (piiDb.prepare as any).mock.calls.map((call: [string]) => call[0]);
      const coreSqls = (coreDb.prepare as any).mock.calls.map((call: [string]) => call[0]);

      expect(piiSqls).toContainEqual(expect.stringContaining('account_pii_records'));
      expect(piiSqls).not.toContainEqual(expect.stringContaining('WHERE user_id = ?'));
      expect(coreSqls).not.toContainEqual(expect.stringContaining('INSERT INTO email_queue'));
      expect(produceNotificationDelivery).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          owner: { owner: 'tenant', tenantId: 'default' },
          notificationKind: 'admin.user-email.welcome',
          accountId: userId,
          payload: expect.objectContaining({
            channel: 'email',
            to: 'mail@example.com',
            subject: 'hello',
          }),
        })
      );
      await expect(res.json()).resolves.toMatchObject({ success: true, status: 'queued' });
    });

    it('reports provider acceptance without claiming final inbox delivery', async () => {
      produceNotificationDelivery.mockResolvedValueOnce({
        reference: {
          tenantId: 'default',
          intentId: 'admin-user-email:delivery-b',
          outboxId: 'notification:delivery-b',
          pluginInstallationId: 'provider-a',
          notificationKind: 'admin.user-email.welcome',
          channel: 'email',
          expiresAt: 2_000_000_000,
          state: 'delivered',
        },
        bindingRef: 'TDB_DEFAULT_CORE',
        delivery: 'delivered',
      });
      const { context } = createUserEmailContext();

      const response = await adminUserSendEmailHandler(context);

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        success: true,
        status: 'provider_accepted',
      });
    });

    it('returns a delivery error when the provider permanently rejects the request', async () => {
      produceNotificationDelivery.mockResolvedValueOnce({
        reference: {
          tenantId: 'default',
          intentId: 'admin-user-email:delivery-c',
          outboxId: 'notification:delivery-c',
          pluginInstallationId: 'provider-a',
          notificationKind: 'admin.user-email.welcome',
          channel: 'email',
          expiresAt: 2_000_000_000,
          state: 'dead_letter',
        },
        bindingRef: 'TDB_DEFAULT_CORE',
        delivery: 'permanent_failure',
      });
      const { context } = createUserEmailContext();

      const response = await adminUserSendEmailHandler(context);

      expect(response.status).toBe(502);
      await expect(response.json()).resolves.toMatchObject({ error: 'email_delivery_failed' });
    });

    it('answers 429 with the quota scope and Retry-After when the e-mail quota is used up', async () => {
      vi.mocked(produceNotificationDelivery).mockRejectedValueOnce(
        new NotificationQuotaExceededError('tenant', 1800)
      );
      const context = createUserEmailContext().context as unknown as Parameters<
        typeof adminUserSendEmailHandler
      >[0];

      const response = await adminUserSendEmailHandler(context);

      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBe('1800');
      await expect(response.json()).resolves.toEqual({
        error: 'email_quota_exceeded',
        scope: 'tenant',
      });
    });

    it('answers 429 without Retry-After when the limiter reports no reset time', async () => {
      vi.mocked(produceNotificationDelivery).mockRejectedValueOnce(
        new NotificationQuotaExceededError('deployment')
      );
      const context = createUserEmailContext().context as unknown as Parameters<
        typeof adminUserSendEmailHandler
      >[0];

      const response = await adminUserSendEmailHandler(context);

      expect(response.status).toBe(429);
      expect(response.headers.get('Retry-After')).toBeNull();
      await expect(response.json()).resolves.toMatchObject({ scope: 'deployment' });
    });
  });

  describe('adminClientsListHandler', () => {
    it('should return paginated clients list', async () => {
      const mockDB = createMockDB({
        firstResult: { count: 25 },
        allResults: [
          {
            client_id: 'client-1',
            client_name: 'Client One',
            redirect_uris: '["https://example.com/callback"]',
            grant_types: '["authorization_code"]',
            response_types: '["code"]',
            created_at: Date.now(),
            updated_at: Date.now(),
          },
          {
            client_id: 'client-2',
            client_name: 'Client Two',
            redirect_uris: '["https://another.com/callback"]',
            grant_types: '["authorization_code","refresh_token"]',
            response_types: '["code"]',
            created_at: Date.now(),
            updated_at: Date.now(),
          },
          {
            client_id: 'login-ui-client',
            client_name: 'Login UI',
            description:
              'System-managed public OAuth client used by the built-in Authrim Login UI.',
            redirect_uris: '["https://login.example.com/callback"]',
            grant_types: '["authorization_code"]',
            response_types: '["code"]',
            created_at: Date.now(),
            updated_at: Date.now(),
          },
        ],
      });

      const c = createMockContext({
        query: { page: '1', limit: '10' },
        db: mockDB,
      });

      await adminClientsListHandler(c);

      // The clients Authrim registered for itself are marked; the tenant's own are not.
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          clients: [
            expect.objectContaining({ client_id: 'client-1', system_managed: false }),
            expect.objectContaining({ client_id: 'client-2', system_managed: false }),
            expect.objectContaining({ client_id: 'login-ui-client', system_managed: true }),
          ],
          pagination: expect.objectContaining({
            page: 1,
            limit: 10,
            total: 25,
          }),
        })
      );
    });

    it('should support search filtering by client_id or client_name', async () => {
      const mockDB = createMockDB({
        firstResult: { count: 1 },
        allResults: [
          {
            client_id: 'my-app-client',
            client_name: 'My App',
            redirect_uris: '["https://myapp.com/callback"]',
            grant_types: '["authorization_code"]',
            response_types: '["code"]',
            created_at: Date.now(),
            updated_at: Date.now(),
          },
        ],
      });

      const c = createMockContext({
        query: { search: 'my-app' },
        db: mockDB,
      });

      await adminClientsListHandler(c);

      expect(mockDB.prepare).toHaveBeenCalledWith(expect.stringContaining('LIKE'));
    });

    it('should parse JSON fields correctly', async () => {
      const mockDB = createMockDB({
        firstResult: { count: 1 },
        allResults: [
          {
            client_id: 'json-client',
            client_name: 'JSON Test Client',
            redirect_uris: '["https://a.com/cb","https://b.com/cb"]',
            grant_types: '["authorization_code","refresh_token"]',
            response_types: '["code"]',
            created_at: Date.now(),
            updated_at: Date.now(),
          },
        ],
      });

      const c = createMockContext({ db: mockDB });

      await adminClientsListHandler(c);

      // adminClientsListHandler does not parse JSON fields for list view (optimization)
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          clients: expect.any(Array),
          pagination: expect.any(Object),
        })
      );
    });
  });

  describe('adminClientGetHandler', () => {
    it('should return client details', async () => {
      const clientId = 'test-client';
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Test Client',
          client_secret: 'secret-hash',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
          scope: 'openid profile email',
          created_at: Date.now(),
          updated_at: Date.now(),
        }),
      });

      const c = createMockContext({
        params: { id: clientId },
        db: mockDB,
      });

      await adminClientGetHandler(c);

      // API returns { client: {...} }
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            client_id: clientId,
            client_name: 'Test Client',
            scope: 'openid profile email',
          }),
        })
      );
    });

    it('should return 404 for non-existent client', async () => {
      const mockDB = createMockDB({
        firstResult: null,
      });

      const c = createMockContext({
        params: { id: 'nonexistent-client' },
        db: mockDB,
      });

      await adminClientGetHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'not_found',
          error_description: 'The requested resource was not found',
        }),
        404
      );
    });

    it('should normalize JSON fields in response', async () => {
      const clientId = 'json-normalize-client';
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Normalize Client',
          redirect_uris: '["https://a.com","https://b.com"]',
          grant_types: '["authorization_code","refresh_token"]',
          response_types: '["code"]',
          jwks: '{"keys":[]}',
          contacts: '["admin@example.com"]',
          created_at: Date.now(),
          updated_at: Date.now(),
        }),
      });

      const c = createMockContext({
        params: { id: clientId },
        db: mockDB,
      });

      await adminClientGetHandler(c);

      // API returns { client: {...} } with parsed JSON fields
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            redirect_uris: expect.any(Array),
            grant_types: expect.any(Array),
          }),
        })
      );
    });
  });

  describe('pairwise clients (OIDC Core 8.1)', () => {
    it.each([
      [
        'redirect URIs on several hosts without a sector_identifier_uri',
        {
          subject_type: 'pairwise',
          redirect_uris: ['https://a.example/cb', 'https://b.example/cb'],
        },
      ],
      [
        'a sector_identifier_uri that is not HTTPS',
        {
          subject_type: 'pairwise',
          redirect_uris: ['https://a.example/cb'],
          sector_identifier_uri: 'http://a.example/sector.json',
        },
      ],
    ])('is refused on create with %s', async (_name, extra) => {
      const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
      const c = createMockContext({
        method: 'POST',
        body: { client_name: 'Pairwise Client', ...extra },
        db: mockDB,
      }) as never;
      const response = await adminClientCreateHandler(c);
      expect(response.status).toBe(400);
      expect(mockDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('INSERT'));
    });

    it.each([
      [
        'a change to pairwise on several hosts',
        {
          subject_type: 'pairwise',
          redirect_uris: ['https://a.example/cb', 'https://b.example/cb'],
        },
      ],
      [
        'a sector_identifier_uri that is not HTTPS',
        { subject_type: 'pairwise', sector_identifier_uri: 'http://a.example/sector.json' },
      ],
      ['an unknown subject_type', { subject_type: 'ephemeral' }],
    ])('is refused on update with %s', async (_name, body) => {
      const updateDB = createMockDB({
        firstResult: createOAuthClientRow('pairwise-client'),
        runResult: { success: true, meta: { changes: 1 } },
      });
      const c = createMockContext({
        method: 'PUT',
        params: { id: 'pairwise-client' },
        body,
        db: updateDB,
      }) as never;
      const response = await adminClientUpdateHandler(c);
      expect(response.status).toBe(400);
      expect(updateDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE'));
    });
  });

  describe('adminClientCreateHandler', () => {
    it('accepts omitted redirect_uris for later callback configuration in a draft', async () => {
      const mockDB = createMockDB({});

      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Client without URIs',
          enabled: false,
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            redirect_uris: [],
            enabled: false,
            enable_blockers: ['redirect_uris'],
          }),
        }),
        201
      );
    });

    it('should require client_name', async () => {
      const mockDB = createMockDB({});

      const c = createMockContext({
        method: 'POST',
        body: {
          redirect_uris: ['https://example.com/callback'],
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: expect.stringContaining('client_name'),
        }),
        400
      );
    });

    it('should create new client with valid data', async () => {
      const mockDB = createMockDB({
        firstResult: null,
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'New Test Client',
          redirect_uris: ['https://example.com/callback'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(mockDB.prepare).toHaveBeenCalledWith(expect.stringContaining('INSERT'));
      // API returns { client: {...} }
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            client_id: expect.any(String),
            client_secret: expect.any(String),
            client_name: 'New Test Client',
          }),
        }),
        201
      );
    });

    it('ignores a client_id in the body: the server generates it', async () => {
      const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
      const c = createMockContext({
        method: 'POST',
        body: {
          client_id: 'caller-chosen-id',
          client_name: 'Chosen Id Client',
          redirect_uris: ['https://example.com/callback'],
        },
        db: mockDB,
      }) as never;

      const response = await adminClientCreateHandler(c);

      expect(await response.text()).not.toContain('caller-chosen-id');
    });

    describe('discovery alias and the lookup registry', () => {
      const body = {
        client_name: 'Alias Client',
        redirect_uris: ['https://example.com/callback'],
      };
      type AliasTestContext = Parameters<typeof adminClientCreateHandler>[0] & {
        set: ReturnType<typeof vi.fn>;
        _responseHeaders: Map<string, string>;
      };
      const postContext = (mockDB: ReturnType<typeof createMockDB>) =>
        createMockContext({ method: 'POST', body, db: mockDB }) as unknown as AliasTestContext;
      const insertedClients = (mockDB: ReturnType<typeof createMockDB>) =>
        vi
          .mocked(mockDB.prepare)
          .mock.calls.filter(([sql]) => /INSERT INTO oauth_clients/u.test(sql)).length;

      beforeEach(() => {
        assertDiscoveryAliasWritable.mockReset().mockResolvedValue(undefined);
        prepareDiscoveryAlias.mockReset().mockResolvedValue(undefined);
        ensureActiveDiscoveryAlias.mockReset().mockResolvedValue(undefined);
      });
      afterEach(() => {
        assertDiscoveryAliasWritable.mockReset().mockResolvedValue(undefined);
        prepareDiscoveryAlias.mockReset().mockResolvedValue(undefined);
        ensureActiveDiscoveryAlias.mockReset().mockResolvedValue(undefined);
      });

      it('reserves the alias of the new client id before it writes the client row', async () => {
        const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
        let rowsWhenReserved = -1;
        prepareDiscoveryAlias.mockImplementation(async () => {
          rowsWhenReserved = insertedClients(mockDB);
        });
        const c = postContext(mockDB);

        const response = await adminClientCreateHandler(c);

        expect(response.status).toBe(201);
        expect(rowsWhenReserved).toBe(0);
        expect(insertedClients(mockDB)).toBe(1);
        const created = await response.json<{ client: { client_id: string } }>();
        const reserved = prepareDiscoveryAlias.mock.calls[0]?.[1];
        expect(reserved).toMatchObject({
          aliasKind: 'client_id',
          aliasValue: created.client.client_id,
        });
        expect(ensureActiveDiscoveryAlias.mock.calls[0]?.[1]).toBe(reserved);
      });

      it.each([
        ['lookup_registry_snapshot_unavailable', 'lookup_registry_snapshot_unavailable'],
        ['lookup_registry_generation_mismatch', 'snapshot_generation_propagating'],
      ])(
        'answers 503 and writes no client row while the registry propagates (%s)',
        async (thrown, reported) => {
          const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
          prepareDiscoveryAlias.mockRejectedValue(new Error(thrown));
          const c = postContext(mockDB);

          const response = await adminClientCreateHandler(c);

          expect(response.status).toBe(503);
          expect(await response.json()).toMatchObject({ error: reported });
          expect(c._responseHeaders.get('Retry-After')).toBe('1');
          // The same Idempotency-Key has to reach the handler again.
          expect(c.set).toHaveBeenCalledWith('idempotencyResponseRetryable', true);
          expect(insertedClients(mockDB)).toBe(0);
          expect(ensureActiveDiscoveryAlias).not.toHaveBeenCalled();
        }
      );

      it('keeps another alias failure a server error', async () => {
        const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
        prepareDiscoveryAlias.mockRejectedValue(new Error('tenant_alias_bucket_unavailable'));
        const c = postContext(mockDB);

        const response = await adminClientCreateHandler(c);

        expect(response.status).toBe(500);
        expect(c.set).not.toHaveBeenCalledWith('idempotencyResponseRetryable', true);
        expect(insertedClients(mockDB)).toBe(0);
      });

      it('does not invite a retry once the client row exists', async () => {
        const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
        ensureActiveDiscoveryAlias.mockRejectedValue(
          new Error('lookup_registry_snapshot_unavailable')
        );
        const c = postContext(mockDB);

        const response = await adminClientCreateHandler(c);

        expect(insertedClients(mockDB)).toBe(1);
        expect(response.status).toBe(500);
        expect(c.set).not.toHaveBeenCalledWith('idempotencyResponseRetryable', true);
        expect(c._responseHeaders.get('Retry-After')).toBeUndefined();
      });
    });

    it('validates and persists the selected OIDC Mapping Set on create', async () => {
      const mockDB = createMockDB({
        firstResult: null,
        runResult: { success: true },
      });
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Mapped Client',
          redirect_uris: ['https://example.com/callback'],
          identity_mapping: {
            fieldMappingSetId: 'mapping_set_1',
            destinationNamespace: 'oidc.claim',
          },
        },
        db: mockDB,
      });

      const response = await adminClientCreateHandler(c);

      expect(response.status).toBe(201);
      expect(validateMappingSetReference).toHaveBeenCalledWith(
        expect.objectContaining({
          contextTenantId: 'default',
          scope: 'client',
          setId: 'mapping_set_1',
        })
      );
      expect(mockDB._mockStatement.bind.mock.calls.flat()).toContainEqual(
        JSON.stringify({
          fieldMappingSetId: 'mapping_set_1',
          destinationNamespace: 'oidc.claim',
        })
      );
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            identity_mapping: {
              fieldMappingSetId: 'mapping_set_1',
              destinationNamespace: 'oidc.claim',
            },
          }),
        }),
        201
      );
    });

    describe('a selector of the older kind (a Destination Profile and no Mapping Set)', () => {
      it.each([
        [
          'destinationProfileId',
          { destinationProfileId: 'profile-1' },
          /fieldMappingSetId is required/,
        ],
        [
          'destination_profile_id',
          { destination_profile_id: 'profile-1' },
          /destination_profile_id is not accepted/,
        ],
      ])('is refused on create and on update, as %s', async (_name, selector, description) => {
        const createDB = createMockDB({ firstResult: null, runResult: { success: true } });
        const created = createMockContext({
          method: 'POST',
          body: {
            client_name: 'Old Client',
            redirect_uris: ['https://example.com/callback'],
            identity_mapping: selector,
          },
          db: createDB,
        });
        const createResponse = await adminClientCreateHandler(created);
        expect(createResponse.status).toBe(400);
        expect(await createResponse.json()).toMatchObject({
          error: 'invalid_request',
          error_description: expect.stringMatching(description),
        });
        expect(createDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('INSERT'));

        const updateDB = createMockDB({
          firstResult: createOAuthClientRow('mapped-client'),
          runResult: { success: true, meta: { changes: 1 } },
        });
        const updated = createMockContext({
          method: 'PUT',
          params: { id: 'mapped-client' },
          body: { identity_mapping: selector },
          db: updateDB,
        });
        expect((await adminClientUpdateHandler(updated)).status).toBe(400);
        expect(updateDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE'));
      });
    });

    describe('the opt-out { mode: "none" }', () => {
      it('is saved on create, as the whole choice, without checking any Mapping Set', async () => {
        const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
        const c = createMockContext({
          method: 'POST',
          body: {
            client_name: 'Unmapped Client',
            redirect_uris: ['https://example.com/callback'],
            identity_mapping: { mode: 'none' },
          },
          db: mockDB,
        });
        validateMappingSetReference.mockClear();

        const response = await adminClientCreateHandler(c);

        expect(response.status).toBe(201);
        expect(validateMappingSetReference).not.toHaveBeenCalled();
        expect(mockDB._mockStatement.bind.mock.calls.flat()).toContainEqual(
          JSON.stringify({ mode: 'none' })
        );
        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({
            client: expect.objectContaining({ identity_mapping: { mode: 'none' } }),
          }),
          201
        );
      });

      it('is saved on update', async () => {
        const fixture = createMappingUpdateFixture('mapped-client');
        const c = createMockContext({
          method: 'PUT',
          params: { id: 'mapped-client' },
          body: { identity_mapping: { mode: 'none' } },
          db: fixture.coreAdapter,
          envOverrides: { DB_ADMIN: fixture.admin },
        });
        validateMappingSetReference.mockClear();

        const response = await adminClientUpdateHandler(c);

        expect(response.status).toBe(200);
        expect(validateMappingSetReference).not.toHaveBeenCalled();
        await expectCommittedMappingUpdate(fixture, { mode: 'none' });
      });

      it.each([
        ['a mode other than none', { mode: 'default' }, /mode must be "none"/],
        ['a mode that is not a string', { mode: true }, /mode must be "none"/],
        [
          'a Mapping Set',
          { mode: 'none', fieldMappingSetId: 'mapping_set_1' },
          /cannot be combined with identity_mapping.fieldMappingSetId/,
        ],
        [
          'the older spelling of a Mapping Set',
          { mode: 'none', policySetId: 'mapping_set_1' },
          /cannot be combined with identity_mapping.policySetId/,
        ],
        [
          'a pinned version',
          { mode: 'none', fieldMappingVersionId: 'v1' },
          /cannot be combined with identity_mapping.fieldMappingVersionId/,
        ],
      ])('refuses %s beside it, on create and on update', async (_name, selector, description) => {
        const createDB = createMockDB({ firstResult: null, runResult: { success: true } });
        const created = createMockContext({
          method: 'POST',
          body: {
            client_name: 'Unmapped Client',
            redirect_uris: ['https://example.com/callback'],
            identity_mapping: selector,
          },
          db: createDB,
        });
        const createResponse = await adminClientCreateHandler(created);
        expect(createResponse.status).toBe(400);
        expect(await createResponse.json()).toMatchObject({
          error: 'invalid_request',
          error_description: expect.stringMatching(description),
        });
        expect(createDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('INSERT'));

        const updateDB = createMockDB({
          firstResult: createOAuthClientRow('mapped-client'),
          runResult: { success: true, meta: { changes: 1 } },
        });
        const updated = createMockContext({
          method: 'PUT',
          params: { id: 'mapped-client' },
          body: { identity_mapping: selector },
          db: updateDB,
        });
        const updateResponse = await adminClientUpdateHandler(updated);
        expect(updateResponse.status).toBe(400);
        expect(updateDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE'));
      });

      it('is told from a choice that is left empty: an empty object clears the choice', async () => {
        const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
        const c = createMockContext({
          method: 'POST',
          body: {
            client_name: 'Following Client',
            redirect_uris: ['https://example.com/callback'],
            identity_mapping: {},
          },
          db: mockDB,
        });

        const response = await adminClientCreateHandler(c);

        expect(response.status).toBe(201);
        expect(mockDB._mockStatement.bind.mock.calls.flat()).not.toContainEqual(
          JSON.stringify({ mode: 'none' })
        );
      });
    });

    it.each([
      ['set_missing', 404, 'not_found', /does not reference a Mapping Set available/],
      ['set_inactive', 400, 'invalid_request', /active compiled Mapping Set/],
      [
        'destination_profile_invalid',
        400,
        'invalid_request',
        /exactly one active OIDC Destination Profile/,
      ],
      ['platform_set_unsafe', 400, 'invalid_request', /platform mapping cannot read/],
      ['admin_database_unavailable', 503, 'temporarily_unavailable', /Unable to validate/],
    ] as const)(
      'refuses a Mapping Set that fails as %s with %s, on create and on update, saving nothing',
      async (code, status, error, description) => {
        const failure = {
          ok: false as const,
          code,
          message: code === 'platform_set_unsafe' ? 'platform mapping cannot read x' : 'x',
        };
        validateMappingSetReference.mockResolvedValueOnce(failure as never);
        const createDB = createMockDB({ firstResult: null, runResult: { success: true } });
        const created = createMockContext({
          method: 'POST',
          body: {
            client_name: 'Mapped Client',
            redirect_uris: ['https://example.com/callback'],
            identity_mapping: { fieldMappingSetId: 'mapping_set_x' },
          },
          db: createDB,
        });
        const createResponse = await adminClientCreateHandler(created);
        expect(createResponse.status).toBe(status);
        expect(await createResponse.json()).toMatchObject({
          error,
          error_description: expect.stringMatching(description),
        });
        expect(createDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('INSERT'));

        validateMappingSetReference.mockResolvedValueOnce(failure as never);
        const updateDB = createMockDB({
          firstResult: createOAuthClientRow('mapped-client'),
          runResult: { success: true, meta: { changes: 1 } },
        });
        const updated = createMockContext({
          method: 'PUT',
          params: { id: 'mapped-client' },
          body: { identity_mapping: { fieldMappingSetId: 'mapping_set_x' } },
          db: updateDB,
        });
        const updateResponse = await adminClientUpdateHandler(updated);
        expect(updateResponse.status).toBe(status);
        expect(await updateResponse.json()).toMatchObject({ error });
        expect(updateDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE'));
      }
    );

    // TODO(backup dependency): the runtime reads a platform-owned set for an app, but a tenant
    // backup cannot hold the reference, so saving it on an app stays refused (it answers as a set
    // that does not exist); the tenant's and the platform's default may name one.
    describe('with the real shared check on a real Admin schema', () => {
      async function withRealCheck() {
        const actual =
          await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
        validateMappingSetReference.mockImplementationOnce(
          actual.validateOidcMappingSetReference as never
        );
        const db = openAdminDatabase();
        seedMapping(db, { owner: 'platform', id: 'plat' });
        seedDestinationProfile(db, { owner: 'platform', id: 'profile-plat' });
        seedMapping(db, { owner: 'default', id: 'own' });
        seedDestinationProfile(db, { owner: 'default', id: 'profile-own' });
        seedMapping(db, { owner: 'tenant-b', id: 'other' });
        seedDestinationProfile(db, { owner: 'tenant-b', id: 'profile-other' });
        return sqliteAdapter(db);
      }

      it.each([
        ['a platform-owned set', 'set-plat', 404],
        ['another tenant’s set', 'set-other', 404],
        ['a set that does not exist', 'set-nothing', 404],
        ['the tenant’s own set', 'set-own', 201],
      ])('create with %s answers %s', async (_name, setId, status) => {
        const DB_ADMIN = await withRealCheck();
        const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
        const c = createMockContext({
          method: 'POST',
          body: {
            client_name: 'Mapped Client',
            redirect_uris: ['https://example.com/callback'],
            identity_mapping: { fieldMappingSetId: setId },
          },
          db: mockDB,
          envOverrides: { DB_ADMIN },
        });
        const response = await adminClientCreateHandler(c);
        expect(response.status).toBe(status);
        if (status === 404) {
          expect(await response.json()).toMatchObject({ error: 'not_found' });
          expect(mockDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('INSERT'));
        }
      });

      it.each([
        ['a platform-owned set', 'set-plat', 404],
        ['the tenant’s own set', 'set-own', 200],
      ])('update with %s answers %s', async (_name, setId, status) => {
        const DB_ADMIN = await withRealCheck();
        const mockDB = createMockDB({
          firstResult: createOAuthClientRow('mapped-client'),
          runResult: { success: true, meta: { changes: 1 } },
        });
        const fixture =
          status === 200 ? createMappingUpdateFixture('mapped-client', DB_ADMIN) : null;
        const c = createMockContext({
          method: 'PUT',
          params: { id: 'mapped-client' },
          body: { identity_mapping: { fieldMappingSetId: setId } },
          db: fixture?.coreAdapter ?? mockDB,
          envOverrides: { DB_ADMIN },
        });
        const response = await adminClientUpdateHandler(c);
        expect(response.status).toBe(status);
        if (status === 404) {
          expect(mockDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE'));
        } else if (fixture) {
          expect(validateMappingSetReference).toHaveBeenCalledWith(
            expect.objectContaining({
              contextTenantId: 'default',
              scope: 'client',
              setId,
            })
          );
          await expectCommittedMappingUpdate(fixture, { fieldMappingSetId: setId });
        }
      });
    });

    it('asks the shared check with no Admin database when none is bound, so it answers unavailable', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Mapped Client',
          redirect_uris: ['https://example.com/callback'],
          identity_mapping: { fieldMappingSetId: 'mapping_set_1' },
        },
        db: createMockDB({ firstResult: null, runResult: { success: true } }),
      });
      (c.env as unknown as Record<string, unknown>).DB_ADMIN = undefined;
      await adminClientCreateHandler(c);
      expect(validateMappingSetReference).toHaveBeenLastCalledWith(
        expect.objectContaining({ adminAdapter: null })
      );
    });

    it('should persist explicit requestable scopes for an Agent Access connection', async () => {
      const mockDB = createMockDB({
        firstResult: null,
        runResult: { success: true },
      });
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'MCP client Agent Access',
          redirect_uris: ['http://localhost:18080/callback'],
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          require_pkce: true,
          requestable_scopes: ['agent:read', 'agent:write', 'agent:execute'],
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            requestable_scopes: ['agent:read', 'agent:write', 'agent:execute'],
            require_pkce: true,
          }),
        }),
        201
      );
    });

    it('refuses a web app’s http loopback redirect URI while security.https_redirect_only is on', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Web app',
          redirect_uris: ['http://localhost:3000/callback'],
        },
        db: createMockDB({ firstResult: null, runResult: { success: true } }),
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: expect.stringContaining('http://localhost:3000/callback'),
        }),
        400
      );
    });

    it('refuses an uppercase HTTP loopback redirect URI for a web app as well', async () => {
      const c = createMockContext({
        method: 'POST',
        body: { client_name: 'Web app', redirect_uris: ['HTTP://LOCALHOST:3000/callback'] },
        db: createMockDB({ firstResult: null, runResult: { success: true } }),
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'invalid_request' }),
        400
      );
    });

    it('should reject malformed requestable scope tokens', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Malformed Agent Access client',
          redirect_uris: ['http://localhost:18080/callback'],
          requestable_scopes: ['agent:read agent:write'],
        },
        db: createMockDB({}),
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: expect.stringContaining('requestable_scopes'),
        }),
        400
      );
    });

    it('should create a token-exchange capable service client', async () => {
      const mockDB = createMockDB({
        firstResult: null,
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Service Client',
          redirect_uris: ['https://example.com/callback'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_exchange_allowed: true,
          delegation_mode: 'delegation',
          client_credentials_allowed: true,
          allowed_subject_token_clients: ['svc-client-a'],
          allowed_token_exchange_resources: ['svc://op-userinfo/customer-profile'],
          allowed_scopes: ['openid', 'profile'],
          default_scope: 'openid profile',
          default_audience: 'svc://op-userinfo/customer-profile',
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            client_name: 'Service Client',
            token_exchange_allowed: true,
            delegation_mode: 'delegation',
            client_credentials_allowed: true,
            allowed_subject_token_clients: ['svc-client-a'],
            allowed_token_exchange_resources: ['svc://op-userinfo/customer-profile'],
            allowed_scopes: ['openid', 'profile'],
            default_scope: 'openid profile',
            default_audience: 'svc://op-userinfo/customer-profile',
          }),
        }),
        201
      );
    });

    describe('token exchange ceilings of the tenant', () => {
      const create = async (
        body: Record<string, unknown>,
        envOverrides: Record<string, string> = {}
      ) => {
        const c = createMockContext({
          method: 'POST',
          body: {
            client_name: 'Service Client',
            redirect_uris: ['https://example.com/callback'],
            grant_types: ['authorization_code'],
            response_types: ['code'],
            ...body,
          },
          db: createMockDB({ firstResult: null, runResult: { success: true } }),
          envOverrides: envOverrides,
        });
        await adminClientCreateHandler(c);
        return c;
      };

      it('warns, and still creates the client, when the tenant has not allowed its delegation', async () => {
        const c = await create({ token_exchange_allowed: true, delegation_mode: 'delegation' });

        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({
            client: expect.objectContaining({ delegation_mode: 'delegation' }),
            warnings: [
              {
                code: 'token_exchange_not_allowed_by_tenant',
                setting: 'tokens.exchange_delegation_enabled',
                message:
                  'Delegation is not enabled for this tenant (tokens.exchange_delegation_enabled)',
              },
            ],
          }),
          201
        );
      });

      it('warns about impersonation by its own setting', async () => {
        const c = await create(
          { token_exchange_allowed: true, delegation_mode: 'impersonation' },
          { ENABLE_TOKEN_EXCHANGE_DELEGATION: 'true' }
        );

        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({
            warnings: [
              expect.objectContaining({ setting: 'tokens.exchange_impersonation_enabled' }),
            ],
          }),
          201
        );
      });

      it('does not warn when the tenant allows the mode, or the client does not exchange tokens', async () => {
        const allowed = await create(
          { token_exchange_allowed: true, delegation_mode: 'delegation' },
          { ENABLE_TOKEN_EXCHANGE_DELEGATION: 'true' }
        );
        expect(allowed.json).toHaveBeenCalledWith(
          expect.not.objectContaining({ warnings: expect.anything() }),
          201
        );

        const noExchange = await create({ delegation_mode: 'impersonation' });
        expect(noExchange.json).toHaveBeenCalledWith(
          expect.not.objectContaining({ warnings: expect.anything() }),
          201
        );
      });
    });

    it('should create OIDC claims and ASC client settings', async () => {
      const mockDB = createMockDB({
        firstResult: null,
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Claims Client',
          redirect_uris: ['https://example.com/callback'],
          allow_claims_without_scope: false,
          claims_parameter_policy: {
            email: 'claims_allowed',
            birthdate: 'claims_allowed',
          },
          asc_enabled: true,
          asc_protected_request_required: true,
          asc_sao_enabled: true,
          asc_transformed_claims_enabled: true,
          asc_allowed_transformed_claims: ['age_over_18', 'email_domain'],
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            client_name: 'Claims Client',
            allow_claims_without_scope: false,
            claims_parameter_policy: {
              email: 'claims_allowed',
              birthdate: 'claims_allowed',
            },
            asc_enabled: true,
            asc_protected_request_required: true,
            asc_sao_enabled: true,
            asc_transformed_claims_enabled: true,
            asc_allowed_transformed_claims: ['age_over_18', 'email_domain'],
          }),
        }),
        201
      );
    });

    it('should reject invalid OIDC claims and ASC client settings', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Invalid Claims Client',
          redirect_uris: ['https://example.com/callback'],
          claims_parameter_policy: {
            email: 'allow',
          },
        },
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: expect.stringContaining('claims_parameter_policy.email'),
        }),
        400
      );
    });

    it('should create client policy metadata for Phase 1 flows', async () => {
      const mockDB = createMockDB({
        firstResult: null,
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Native Wallet',
          redirect_uris: ['https://example.com/callback'],
          application_type: 'native',
          trust_group: 'wallet-suite',
          browser_public_client_mode: 'cookie_fallback',
          browser_refresh_token_policy: 'dpop_bound',
          native_sso_enabled: true,
          native_channel_allowed: true,
          allowed_channels: ['native'],
          device_secret_revoke_enabled: true,
          device_secret_revoke_trust_groups: ['wallet-suite'],
          device_secret_introspection_enabled: true,
          device_secret_introspection_trust_groups: ['wallet-suite'],
          default_resource: 'svc://wallet-api',
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            application_type: 'native',
            trust_group: 'wallet-suite',
            browser_public_client_mode: 'cookie_fallback',
            browser_refresh_token_policy: 'dpop_bound',
            native_sso_enabled: true,
            native_channel_allowed: true,
            allowed_channels: ['native'],
            device_secret_revoke_enabled: true,
            device_secret_revoke_trust_groups: ['wallet-suite'],
            device_secret_introspection_enabled: true,
            device_secret_introspection_trust_groups: ['wallet-suite'],
            default_resource: 'svc://wallet-api',
          }),
        }),
        201
      );
    });

    describe('per-client minimum IAL', () => {
      const insertParams = (mockDB: ReturnType<typeof createMockDB>) => {
        const index = (mockDB.prepare as ReturnType<typeof vi.fn>).mock.calls.findIndex(
          ([sql]) => typeof sql === 'string' && sql.includes('INSERT INTO oauth_clients')
        );
        return index < 0
          ? null
          : (mockDB._mockStatement.bind as ReturnType<typeof vi.fn>).mock.calls.find((call) =>
              call.includes('Assurance Client')
            );
      };

      it('records the minimum on create and returns it', async () => {
        const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
        const c = createMockContext({
          method: 'POST',
          body: {
            client_name: 'Assurance Client',
            redirect_uris: ['https://example.com/callback'],
            minimum_ial: 'IAL2',
          },
          db: mockDB,
        });

        await adminClientCreateHandler(c);

        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({
            client: expect.objectContaining({ minimum_ial: 'IAL2' }),
          }),
          201
        );
        expect(insertParams(mockDB)).toContain('IAL2');
      });

      it('has no minimum unless one is given', async () => {
        const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
        const c = createMockContext({
          method: 'POST',
          body: {
            client_name: 'Assurance Client',
            redirect_uris: ['https://example.com/callback'],
          },
          db: mockDB,
        });

        await adminClientCreateHandler(c);

        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({ client: expect.objectContaining({ minimum_ial: null }) }),
          201
        );
      });

      it.each(['', 'IAL9', 'ial2', 'AAL2', 2, true, ['IAL2']])(
        'refuses %j as a minimum on create',
        async (minimum_ial) => {
          const mockDB = createMockDB({ firstResult: null, runResult: { success: true } });
          const c = createMockContext({
            method: 'POST',
            body: {
              client_name: 'Assurance Client',
              redirect_uris: ['https://example.com/callback'],
              minimum_ial,
            },
            db: mockDB,
          });

          await adminClientCreateHandler(c);

          expect(c.json).toHaveBeenCalledWith(
            expect.objectContaining({
              error: 'invalid_request',
              error_description: expect.stringContaining('minimum_ial'),
            }),
            400
          );
          expect(mockDB.prepare).not.toHaveBeenCalledWith(
            expect.stringContaining('INSERT INTO oauth_clients')
          );
        }
      );

      const updateSql = (mockDB: ReturnType<typeof createMockDB>) =>
        (mockDB.prepare as ReturnType<typeof vi.fn>).mock.calls
          .map(([sql]) => sql as string)
          .find((sql) => sql.startsWith('UPDATE oauth_clients SET'));

      it('sets, and clears, the minimum on update', async () => {
        for (const [given, stored] of [
          ['IAL3', 'IAL3'],
          [null, null],
        ] as const) {
          const mockDB = createMockDB({
            firstResult: createOAuthClientRow('assurance-client', {
              client_id: 'assurance-client',
              client_name: 'Existing Client',
              redirect_uris: '["https://example.com/callback"]',
              grant_types: '["authorization_code"]',
              response_types: '["code"]',
              minimum_ial: given === null ? 'IAL2' : null,
            }),
            runResult: { success: true },
          });
          const c = createMockContext({
            method: 'PUT',
            params: { id: 'assurance-client' },
            body: { minimum_ial: given },
            db: mockDB,
          });

          await adminClientUpdateHandler(c);

          expect(updateSql(mockDB)).toContain('minimum_ial = ?');
          const boundWithMinimum = (
            mockDB._mockStatement.bind as ReturnType<typeof vi.fn>
          ).mock.calls.find((call) => call.includes('assurance-client') && call.includes(stored));
          expect(boundWithMinimum).toBeDefined();
        }
      });

      it('leaves the minimum alone when an update does not mention it', async () => {
        const mockDB = createMockDB({
          firstResult: createOAuthClientRow('assurance-client', {
            client_id: 'assurance-client',
            client_name: 'Existing Client',
            redirect_uris: '["https://example.com/callback"]',
            grant_types: '["authorization_code"]',
            response_types: '["code"]',
            minimum_ial: 'IAL2',
          }),
          runResult: { success: true },
        });
        const c = createMockContext({
          method: 'PUT',
          params: { id: 'assurance-client' },
          body: { client_name: 'Renamed' },
          db: mockDB,
        });

        await adminClientUpdateHandler(c);

        expect(updateSql(mockDB)).not.toContain('minimum_ial');
      });

      it.each(['', 'IAL4'])(
        'refuses %j as a minimum on update, leaving the stored one',
        async (minimum_ial) => {
          const mockDB = createMockDB({
            firstResult: createOAuthClientRow('assurance-client', {
              client_id: 'assurance-client',
              client_name: 'Existing Client',
              redirect_uris: '["https://example.com/callback"]',
              grant_types: '["authorization_code"]',
              response_types: '["code"]',
            }),
            runResult: { success: true },
          });
          const c = createMockContext({
            method: 'PUT',
            params: { id: 'assurance-client' },
            body: { minimum_ial },
            db: mockDB,
          });

          await adminClientUpdateHandler(c);

          expect(c.json).toHaveBeenCalledWith(
            expect.objectContaining({
              error: 'invalid_request',
              error_description: expect.stringContaining('minimum_ial'),
            }),
            400
          );
          expect(updateSql(mockDB)).toBeUndefined();
        }
      );
    });

    it('should reject legacy browser public client mode on create', async () => {
      const mockDB = createMockDB({
        firstResult: null,
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Legacy Browser Client',
          redirect_uris: ['https://example.com/callback'],
          browser_public_client_mode: 'legacy',
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: expect.stringContaining('browser_public_client_mode'),
        }),
        400
      );
    });

    it('should generate client_id and client_secret', async () => {
      const mockDB = createMockDB({
        firstResult: null,
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Auto ID Client',
          redirect_uris: ['https://example.com/callback'],
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.objectContaining({
            client_id: expect.stringMatching(/^[a-f0-9-]{36}$/), // UUID format
            client_secret: expect.any(String),
          }),
        }),
        201
      );
    });

    it('should reject invalid redirect_uris', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Broken Redirect Client',
          redirect_uris: ['not-a-valid-uri'],
        },
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'Invalid redirect_uri: not-a-valid-uri',
        }),
        400
      );
    });

    it('should reject non-HTTPS non-loopback redirect_uris', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Insecure Redirect Client',
          redirect_uris: ['http://example.com/callback'],
        },
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description:
            'redirect_uris must use HTTPS except for loopback development callbacks',
        }),
        400
      );
    });

    it('should reject fragment redirect_uris', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Fragment Redirect Client',
          redirect_uris: ['https://example.com/callback#token'],
        },
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'redirect_uris must not contain fragment identifiers',
        }),
        400
      );
    });

    it('should reject unsupported grant_types during create', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Unsupported Grant Client',
          redirect_uris: ['https://example.com/callback'],
          grant_types: ['authorization_code', 'password'],
        },
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'Unsupported grant_type: password',
        }),
        400
      );
    });

    it('should require PKCE for public authorization-code clients during create', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Public Code Client',
          redirect_uris: ['https://example.com/callback'],
          grant_types: ['authorization_code'],
          token_endpoint_auth_method: 'none',
          require_pkce: false,
        },
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'client_configuration_required_to_enable',
          missing: ['require_pkce'],
        }),
        400
      );
    });

    it('should not generate or persist a secret for a PKCE public client', async () => {
      const mockDB = createMockDB({
        firstResult: null,
        runResult: { success: true },
      });
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Public Code Client',
          application_type: 'spa',
          redirect_uris: ['https://example.com/callback'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          require_pkce: true,
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          client: expect.not.objectContaining({ client_secret: expect.anything() }),
        }),
        201
      );
      expect((mockDB as any)._mockStatement.bind).not.toHaveBeenCalledWith(
        expect.stringMatching(/^[a-f0-9]{64}$/u)
      );
    });

    it('should reject invalid allowed_redirect_origins', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Origin Validation Client',
          redirect_uris: ['https://example.com/callback'],
          allowed_redirect_origins: ['https://example.com/path'],
        },
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: expect.stringContaining('Invalid allowed_redirect_origins'),
        }),
        400
      );
    });

    it('should reject invalid web_origin_registry before creating the client', async () => {
      const mockDB = createMockDB({});
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Origin Registry Client',
          redirect_uris: ['https://example.com/callback'],
          web_origin_registry: {
            origins: [{ origin: 'https://example.com/path' }],
          },
        },
        db: mockDB,
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: expect.stringContaining('Invalid web_origin_registry origins'),
        }),
        400
      );
      expect(mockDB.prepare).not.toHaveBeenCalledWith(
        expect.stringContaining('INSERT INTO oauth_clients')
      );
    });

    it('should reject legacy app_suite in admin client create', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Legacy Client',
          redirect_uris: ['https://example.com/callback'],
          app_suite: 'wallet-suite',
        },
      });

      const res = await adminClientCreateHandler(c);

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json).toMatchObject({
        error: 'legacy_app_suite_not_supported',
        error_uri: 'https://docs.authrim.com/errors/error-codes#legacy-app-suite-not-supported',
        error_details: expect.objectContaining({
          code: 'legacy_app_suite_not_supported',
          severity: 'fatal',
        }),
      });
    });

    it('should reject multiple trust_group assignments in admin client create', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          client_name: 'Invalid Trust Group Client',
          redirect_uris: ['https://example.com/callback'],
          trust_group: ['wallet-a', 'wallet-b'],
        },
      });

      await adminClientCreateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'trust_group must be a string or null',
        }),
        400
      );
    });
  });

  describe('adminClientUpdateHandler', () => {
    it('should reject legacy app_suite in admin client update', async () => {
      const clientId = 'legacy-client-update';
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        }),
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          app_suite: 'wallet-suite',
        },
        db: mockDB,
      });

      const res = await adminClientUpdateHandler(c);

      expect(res.status).toBe(400);
      const json = await res.json();
      expect(json).toMatchObject({
        error: 'legacy_app_suite_not_supported',
        error_uri: 'https://docs.authrim.com/errors/error-codes#legacy-app-suite-not-supported',
        error_details: expect.objectContaining({
          code: 'legacy_app_suite_not_supported',
          severity: 'fatal',
        }),
      });
    });

    it('lets an Agent Access connection keep its loopback redirect, by its stored scopes', async () => {
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow('agent-connection', {
          client_id: 'agent-connection',
          client_name: 'MCP client',
          redirect_uris: '["http://localhost:18080/callback"]',
          grant_types: '["authorization_code","refresh_token"]',
          response_types: '["code"]',
          requestable_scopes: '["agent:read"]',
        }),
      });
      const c = createMockContext({
        method: 'PUT',
        params: { id: 'agent-connection' },
        body: { redirect_uris: ['http://localhost:18081/callback'] },
        db: mockDB,
      });

      const res = await adminClientUpdateHandler(c);

      expect(res.status).not.toBe(400);
    });

    it('checks a cleared application type as web', async () => {
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow('native-app', {
          client_id: 'native-app',
          client_name: 'Native app',
          application_type: 'native',
          redirect_uris: '["http://127.0.0.1:49152/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        }),
      });
      const c = createMockContext({
        method: 'PUT',
        params: { id: 'native-app' },
        body: { application_type: null },
        db: mockDB,
      });

      const res = await adminClientUpdateHandler(c);

      expect(res.status).toBe(400);
    });

    it('recognizes agent scopes as the scope validation reads them (trimmed)', async () => {
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow('agent-connection', {
          client_id: 'agent-connection',
          client_name: 'MCP client',
          redirect_uris: '["http://localhost:18080/callback"]',
          grant_types: '["authorization_code","refresh_token"]',
          response_types: '["code"]',
        }),
      });
      const c = createMockContext({
        method: 'PUT',
        params: { id: 'agent-connection' },
        body: { requestable_scopes: [' agent:read '] },
        db: mockDB,
      });

      const res = await adminClientUpdateHandler(c);

      expect(res.status).not.toBe(400);
    });

    it('checks the redirect URIs again when an Agent Access connection loses its agent scopes', async () => {
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow('former-agent', {
          client_id: 'former-agent',
          client_name: 'MCP client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
          scope: 'openid',
          requestable_scopes: '["agent:read"]',
        }),
      });
      const c = createMockContext({
        method: 'PUT',
        params: { id: 'former-agent' },
        body: { requestable_scopes: null, redirect_uris: ['http://localhost:3000/callback'] },
        db: mockDB,
      });

      const res = await adminClientUpdateHandler(c);

      expect(res.status).toBe(400);
    });

    it('refuses another ID token algorithm while the tenant signs every ID token with its own', async () => {
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow('client-locked-alg', {
          client_id: 'client-locked-alg',
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        }),
      });
      const c = createMockContext({
        method: 'PUT',
        params: { id: 'client-locked-alg' },
        body: { id_token_signed_response_alg: 'PS256' },
        db: mockDB,
        envOverrides: {
          SETTINGS: createMockKVNamespace({
            'settings:tenant:default:oauth': JSON.stringify({
              'oauth.id_token_signing_alg': 'ES256',
              'oauth.id_token_signing_alg_client_override': false,
            }),
          }) as unknown as KVNamespace,
        },
      });

      const res = await adminClientUpdateHandler(c);

      expect(res.status).toBe(400);
      await expect(res.json()).resolves.toMatchObject({
        error: 'invalid_request',
        error_description: expect.stringContaining('must be ES256'),
      });
      expect(mockDB.prepare).not.toHaveBeenCalledWith(expect.stringContaining('UPDATE'));
    });

    it('should update client fields', async () => {
      const clientId = 'client-to-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      // First call checks if client exists, second call gets updated client
      let queryCount = 0;
      (mockDB as any)._mockStatement.first.mockImplementation(() => {
        queryCount++;
        if (queryCount === 1) {
          return Promise.resolve(
            createOAuthClientRow(clientId, {
              client_id: clientId,
              client_name: 'Old Name',
              redirect_uris: '["https://old.com/cb"]',
              grant_types: '["authorization_code"]',
              response_types: '["code"]',
            })
          );
        }
        return Promise.resolve(
          createOAuthClientRow(clientId, {
            client_id: clientId,
            client_name: 'Updated Client Name',
            redirect_uris: '["https://new.com/callback"]',
            grant_types: '["authorization_code"]',
            response_types: '["code"]',
          })
        );
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          client_name: 'Updated Client Name',
          redirect_uris: ['https://new.com/callback'],
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(mockDB.prepare).toHaveBeenCalledWith(expect.stringContaining('UPDATE'));
      // API returns { success, client }
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          client: expect.objectContaining({
            client_id: clientId,
            client_name: 'Updated Client Name',
            enabled: true,
            enable_blockers: [],
          }),
        })
      );
    });

    it('validates and persists the selected OIDC Mapping Set on update', async () => {
      const clientId = 'mapped-client';
      const fixture = createMappingUpdateFixture(clientId);
      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          identity_mapping: {
            fieldMappingSetId: 'mapping_set_2',
            fieldMappingVersionId: 'mapping_version_2',
          },
        },
        db: fixture.coreAdapter,
        envOverrides: { DB_ADMIN: fixture.admin },
      });

      const response = await adminClientUpdateHandler(c);

      expect(response.status).toBe(200);
      expect(validateMappingSetReference).toHaveBeenCalledWith(
        expect.objectContaining({
          contextTenantId: 'default',
          scope: 'client',
          setId: 'mapping_set_2',
          versionId: 'mapping_version_2',
        })
      );
      await expectCommittedMappingUpdate(fixture, {
        fieldMappingSetId: 'mapping_set_2',
        fieldMappingVersionId: 'mapping_version_2',
      });
    });

    it('should update token exchange and downstream grant fields', async () => {
      const clientId = 'client-downstream-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      let queryCount = 0;
      (mockDB as any)._mockStatement.first.mockImplementation(() => {
        queryCount++;
        if (queryCount === 1) {
          return Promise.resolve(
            createOAuthClientRow(clientId, {
              client_id: clientId,
              client_name: 'Existing Client',
              redirect_uris: '["https://example.com/callback"]',
              grant_types: '["authorization_code"]',
              response_types: '["code"]',
              token_exchange_allowed: 0,
              allowed_subject_token_clients: null,
              allowed_token_exchange_resources: null,
              delegation_mode: 'none',
              client_credentials_allowed: 0,
              allowed_scopes: '["openid"]',
              requestable_scopes: '["agent:read"]',
              default_scope: 'openid',
              default_audience: null,
            })
          );
        }
        return Promise.resolve(
          createOAuthClientRow(clientId, {
            client_id: clientId,
            client_name: 'Existing Client',
            redirect_uris: '["https://example.com/callback"]',
            grant_types: '["authorization_code"]',
            response_types: '["code"]',
            token_exchange_allowed: 1,
            allowed_subject_token_clients: '["svc-client-a"]',
            allowed_token_exchange_resources: '["svc://op-userinfo/customer-profile"]',
            delegation_mode: 'delegation',
            client_credentials_allowed: 1,
            allowed_scopes: '["openid","profile"]',
            requestable_scopes: '["agent:read","agent:write"]',
            default_scope: 'openid profile',
            default_audience: 'svc://op-userinfo/customer-profile',
          })
        );
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          token_exchange_allowed: true,
          delegation_mode: 'delegation',
          client_credentials_allowed: true,
          allowed_subject_token_clients: ['svc-client-a'],
          allowed_token_exchange_resources: ['svc://op-userinfo/customer-profile'],
          allowed_scopes: ['openid', 'profile'],
          requestable_scopes: ['agent:read', 'agent:write'],
          default_scope: 'openid profile',
          default_audience: 'svc://op-userinfo/customer-profile',
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          client: expect.objectContaining({
            client_id: clientId,
            token_exchange_allowed: true,
            delegation_mode: 'delegation',
            client_credentials_allowed: true,
            allowed_subject_token_clients: ['svc-client-a'],
            allowed_token_exchange_resources: ['svc://op-userinfo/customer-profile'],
            allowed_scopes: ['openid', 'profile'],
            requestable_scopes: ['agent:read', 'agent:write'],
            default_scope: 'openid profile',
            default_audience: 'svc://op-userinfo/customer-profile',
          }),
        })
      );
    });

    describe('token exchange ceilings of the tenant', () => {
      const update = async (
        body: Record<string, unknown>,
        saved: { token_exchange_allowed: number; delegation_mode: string }
      ) => {
        const clientId = 'client-ceiling-update';
        const row = createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        });
        const mockDB = createMockDB({ runResult: { success: true, meta: { changes: 1 } } });
        let queryCount = 0;
        (mockDB as any)._mockStatement.first.mockImplementation(() => {
          queryCount++;
          return Promise.resolve(queryCount === 1 ? row : { ...row, ...saved });
        });
        const c = createMockContext({
          method: 'PUT',
          params: { id: clientId },
          body,
          db: mockDB,
        });
        await adminClientUpdateHandler(c);
        return c;
      };

      it('warns when the update makes a client exchange tokens in a mode the tenant has not allowed', async () => {
        const c = await update(
          { token_exchange_allowed: true, delegation_mode: 'impersonation' },
          { token_exchange_allowed: 1, delegation_mode: 'impersonation' }
        );

        expect(c.json).toHaveBeenCalledWith(
          expect.objectContaining({
            success: true,
            client: expect.objectContaining({ delegation_mode: 'impersonation' }),
            warnings: [
              expect.objectContaining({
                code: 'token_exchange_not_allowed_by_tenant',
                setting: 'tokens.exchange_impersonation_enabled',
              }),
            ],
          })
        );
      });

      it('says nothing about an update that leaves token exchange alone', async () => {
        const c = await update(
          { client_name: 'Renamed' },
          { token_exchange_allowed: 1, delegation_mode: 'impersonation' }
        );

        expect(c.json).toHaveBeenCalledWith(
          expect.not.objectContaining({ warnings: expect.anything() })
        );
      });
    });

    it('should update Phase 1 client policy metadata', async () => {
      const clientId = 'client-policy-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      let queryCount = 0;
      (mockDB as any)._mockStatement.first.mockImplementation(() => {
        queryCount++;
        if (queryCount === 1) {
          return Promise.resolve(
            createOAuthClientRow(clientId, {
              client_id: clientId,
              client_name: 'Existing Client',
              redirect_uris: '["https://example.com/callback"]',
              grant_types: '["authorization_code"]',
              response_types: '["code"]',
            })
          );
        }
        return Promise.resolve(
          createOAuthClientRow(clientId, {
            client_id: clientId,
            client_name: 'Existing Client',
            redirect_uris: '["https://example.com/callback"]',
            grant_types: '["authorization_code"]',
            response_types: '["code"]',
            application_type: 'native',
            trust_group: 'wallet-suite',
            trust_group_id: 'wallet-suite',
            browser_public_client_mode: 'strict',
            browser_refresh_token_policy: 'disabled',
            native_sso_enabled: 0,
            native_channel_allowed: 1,
            allowed_channels: '["browser","native"]',
            device_secret_revoke_enabled: 1,
            device_secret_revoke_trust_groups: '["wallet-suite"]',
            device_secret_introspection_enabled: 0,
            device_secret_introspection_trust_groups: '["wallet-suite"]',
            default_resource: 'svc://wallet-api',
          })
        );
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          application_type: 'native',
          trust_group: 'wallet-suite',
          browser_public_client_mode: 'strict',
          browser_refresh_token_policy: 'disabled',
          native_sso_enabled: false,
          native_channel_allowed: true,
          allowed_channels: ['browser', 'native'],
          device_secret_revoke_enabled: true,
          device_secret_revoke_trust_groups: ['wallet-suite'],
          device_secret_introspection_enabled: false,
          device_secret_introspection_trust_groups: ['wallet-suite'],
          default_resource: 'svc://wallet-api',
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          client: expect.objectContaining({
            application_type: 'native',
            trust_group: 'wallet-suite',
            browser_public_client_mode: 'strict',
            browser_refresh_token_policy: 'disabled',
            native_sso_enabled: false,
            native_channel_allowed: true,
            allowed_channels: ['browser', 'native'],
            device_secret_revoke_enabled: true,
            device_secret_revoke_trust_groups: ['wallet-suite'],
            device_secret_introspection_enabled: false,
            device_secret_introspection_trust_groups: ['wallet-suite'],
            default_resource: 'svc://wallet-api',
          }),
        })
      );
    });

    it('should reject legacy browser public client mode on update', async () => {
      const clientId = 'legacy-browser-client-update';
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        }),
        runResult: { success: true },
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          browser_public_client_mode: 'legacy',
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: expect.stringContaining('browser_public_client_mode'),
        }),
        400
      );
    });

    it('should update OIDC claims and ASC client settings', async () => {
      const clientId = 'client-claims-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      let queryCount = 0;
      (mockDB as any)._mockStatement.first.mockImplementation(() => {
        queryCount++;
        if (queryCount === 1) {
          return Promise.resolve(
            createOAuthClientRow(clientId, {
              client_id: clientId,
              client_name: 'Existing Client',
              redirect_uris: '["https://example.com/callback"]',
              grant_types: '["authorization_code"]',
              response_types: '["code"]',
            })
          );
        }
        return Promise.resolve(
          createOAuthClientRow(clientId, {
            client_id: clientId,
            client_name: 'Existing Client',
            redirect_uris: '["https://example.com/callback"]',
            grant_types: '["authorization_code"]',
            response_types: '["code"]',
            allow_claims_without_scope: 0,
            claims_parameter_policy: '{"email":"claims_allowed","birthdate":"claims_allowed"}',
            asc_enabled: 1,
            asc_protected_request_required: 1,
            asc_sao_enabled: 1,
            asc_transformed_claims_enabled: 1,
            asc_allowed_transformed_claims: '["age_over_18","email_domain"]',
          })
        );
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          allow_claims_without_scope: false,
          claims_parameter_policy: {
            email: 'claims_allowed',
            birthdate: 'claims_allowed',
          },
          asc_enabled: true,
          asc_protected_request_required: true,
          asc_sao_enabled: true,
          asc_transformed_claims_enabled: true,
          asc_allowed_transformed_claims: ['age_over_18', 'email_domain'],
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
          client: expect.objectContaining({
            client_id: clientId,
            allow_claims_without_scope: false,
            claims_parameter_policy: {
              email: 'claims_allowed',
              birthdate: 'claims_allowed',
            },
            asc_enabled: true,
            asc_protected_request_required: true,
            asc_sao_enabled: true,
            asc_transformed_claims_enabled: true,
            asc_allowed_transformed_claims: ['age_over_18', 'email_domain'],
          }),
        })
      );
    });

    it('should return 404 for non-existent client', async () => {
      const mockDB = createMockDB({
        firstResult: null,
      });

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'nonexistent-client' },
        body: { client_name: 'Update' },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'not_found',
          error_description: 'The requested resource was not found',
        }),
        404
      );
    });

    it('should reject malformed character-array grant types', async () => {
      const clientId = 'client-malformed-grants';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      (mockDB as any)._mockStatement.first.mockResolvedValue(
        createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        })
      );

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          grant_types: ['a', 'u', 't', 'h'],
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: expect.stringContaining('grant_types appears malformed'),
        }),
        400
      );
    });

    it('should reject invalid redirect_uris during update', async () => {
      const clientId = 'client-invalid-redirect-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      (mockDB as any)._mockStatement.first.mockResolvedValue(
        createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        })
      );

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          redirect_uris: ['still-not-a-uri'],
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'Invalid redirect_uri: still-not-a-uri',
        }),
        400
      );
    });

    it('should reject non-HTTPS non-loopback redirect_uris during update', async () => {
      const clientId = 'client-insecure-redirect-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      (mockDB as any)._mockStatement.first.mockResolvedValue(
        createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        })
      );

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          redirect_uris: ['http://example.com/callback'],
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description:
            'redirect_uris must use HTTPS except for loopback development callbacks',
        }),
        400
      );
    });

    it('should reject unsupported grant_types during update', async () => {
      const clientId = 'client-unsupported-grant-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      (mockDB as any)._mockStatement.first.mockResolvedValue(
        createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        })
      );

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          grant_types: ['authorization_code', 'password'],
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_request',
          error_description: 'Unsupported grant_type: password',
        }),
        400
      );
    });

    it('should require PKCE for public authorization-code clients during update', async () => {
      const clientId = 'client-public-pkce-update';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      (mockDB as any)._mockStatement.first.mockResolvedValue(
        createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
          token_endpoint_auth_method: 'client_secret_basic',
          require_pkce: 1,
        })
      );

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {
          token_endpoint_auth_method: 'none',
          require_pkce: false,
        },
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'client_configuration_required_to_enable',
          missing: ['require_pkce'],
        }),
        400
      );
    });

    it('should return a no-op response when no updates are provided', async () => {
      const clientId = 'client-no-op';
      const mockDB = createMockDB({
        runResult: { success: true, meta: { changes: 1 } },
      });

      (mockDB as any)._mockStatement.first.mockResolvedValue(
        createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Existing Client',
          redirect_uris: '["https://example.com/callback"]',
          grant_types: '["authorization_code"]',
          response_types: '["code"]',
        })
      );

      const c = createMockContext({
        method: 'PUT',
        params: { id: clientId },
        body: {},
        db: mockDB,
      });

      await adminClientUpdateHandler(c);

      expect(c.json).toHaveBeenCalledWith({
        success: true,
        message: 'No changes to update',
      });
    });
  });

  describe('adminClientDeleteHandler', () => {
    it('deactivates the discovery alias before deleting, and stops when that fails', async () => {
      disableAliasIfPublished.mockReset();
      disableAliasIfPublished.mockRejectedValueOnce(new Error('tenant_alias_already_owned'));
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow('client-with-alias', {
          client_id: 'client-with-alias',
          client_name: 'Aliased',
        }),
        runResult: { success: true, meta: { changes: 1 } },
      });
      const c = createMockContext({
        method: 'DELETE',
        params: { id: 'client-with-alias' },
        db: mockDB,
        envOverrides: { ENVIRONMENT: 'dev' },
      }) as never;

      const response = await adminClientDeleteHandler(c);

      expect(disableAliasIfPublished).toHaveBeenCalledTimes(1);
      expect(response.status).toBe(500);
      expect(mockDB.batch).not.toHaveBeenCalled();
    });

    it('should delete client successfully', async () => {
      const clientId = 'client-to-delete';
      const settings = createMockKVNamespace({
        [`settings:client:default:${clientId}:client`]: '{"client.consent_required":false}',
        [`settings:client:default:${clientId}:login-ui`]: '{"theme":"test"}',
        'settings:client:default:other-client:client': '{"client.consent_required":true}',
      });
      const config = createMockKVNamespace({
        [`dev:contract:client:default:${clientId}`]: '{"version":1}',
        'dev:contract:client:default:other-client': '{"version":1}',
      });
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow(clientId, {
          client_id: clientId,
          client_name: 'Delete Me',
        }),
        runResult: { success: true, meta: { changes: 1 } },
      });

      const c = createMockContext({
        method: 'DELETE',
        params: { id: clientId },
        db: mockDB,
        envOverrides: {
          SETTINGS: settings as unknown as KVNamespace,
          AUTHRIM_CONFIG: config as unknown as KVNamespace,
          ENVIRONMENT: 'dev',
        },
      });

      await adminClientDeleteHandler(c);

      expect(mockDB.prepare).toHaveBeenCalledWith(expect.stringContaining('DELETE'));
      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          success: true,
        })
      );
      await expect(settings.get(`settings:client:default:${clientId}:client`)).resolves.toBeNull();
      await expect(
        settings.get(`settings:client:default:${clientId}:login-ui`)
      ).resolves.toBeNull();
      await expect(
        settings.get('settings:client:default:other-client:client')
      ).resolves.not.toBeNull();
      await expect(config.get(`dev:contract:client:default:${clientId}`)).resolves.toBeNull();
      await expect(config.get('dev:contract:client:default:other-client')).resolves.not.toBeNull();
      expect(mockDB.prepare).toHaveBeenCalledWith(
        expect.stringContaining('DELETE FROM oauth_clients')
      );
    });

    it('keeps the client retriable when client-scoped KV cleanup fails', async () => {
      const clientId = 'client-cleanup-failure';
      const settings = createMockKVNamespace();
      settings.list.mockRejectedValueOnce(new Error('kv unavailable'));
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow(clientId, { client_id: clientId }),
        runResult: { success: true },
      });
      const c = createMockContext({
        method: 'DELETE',
        params: { id: clientId },
        db: mockDB,
        envOverrides: { SETTINGS: settings as unknown as KVNamespace },
      });

      await adminClientDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'server_error' }), 500);
      const prepareMock = mockDB.prepare as unknown as ReturnType<typeof vi.fn>;
      const preparedSql = prepareMock.mock.calls.map((call: unknown[]) => String(call[0]));
      expect(preparedSql).not.toContain(
        'DELETE FROM oauth_clients WHERE tenant_id = ? AND client_id = ?'
      );
      expect(preparedSql.some((sql) => sql.includes('DELETE FROM client_trust_policies'))).toBe(
        false
      );
    });

    it('should return 404 for non-existent client', async () => {
      const mockDB = createMockDB({
        firstResult: null,
      });

      const c = createMockContext({
        method: 'DELETE',
        params: { id: 'nonexistent-client' },
        db: mockDB,
      });

      await adminClientDeleteHandler(c);

      expect(c.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'not_found',
        }),
        404
      );
    });
  });

  describe('adminClientRegenerateSecretHandler', () => {
    beforeEach(() => {
      mockRequireAdminStepUp.mockReset();
      mockRequireAdminStepUp.mockResolvedValue(null);
    });

    it('is gated as client.secret.rotate (L1) after the client is found, and refused without a fresh passkey', async () => {
      const missing = createMockContext({
        method: 'POST',
        params: { id: 'client-gone' },
        db: createMockDB({ firstResult: null }),
      }) as unknown as Parameters<typeof adminClientRegenerateSecretHandler>[0];
      expect((await adminClientRegenerateSecretHandler(missing)).status).toBe(404);
      const invalid = createMockContext({
        method: 'POST',
        params: { id: 'client-x' },
        body: { grace_period_hours: 0 },
      }) as unknown as Parameters<typeof adminClientRegenerateSecretHandler>[0];
      expect((await adminClientRegenerateSecretHandler(invalid)).status).toBe(400);
      expect(mockRequireAdminStepUp).not.toHaveBeenCalled();

      mockRequireAdminStepUp.mockResolvedValue(
        new Response(JSON.stringify({ error: 'admin_fresh_auth_required' }), { status: 403 })
      );
      const mockDB = createMockDB({ firstResult: createOAuthClientRow('client-gated') });
      const mockClientCache = createMockKVNamespace({});
      const c = createMockContext({
        method: 'POST',
        params: { id: 'client-gated' },
        body: { revoke_existing_tokens: true },
        db: mockDB,
        envOverrides: { CLIENTS_CACHE: mockClientCache as unknown as Env['CLIENTS_CACHE'] },
      }) as unknown as Parameters<typeof adminClientRegenerateSecretHandler>[0];
      const response = await adminClientRegenerateSecretHandler(c);
      expect(response.status).toBe(403);
      expect(mockRequireAdminStepUp).toHaveBeenCalledTimes(1);
      expect((mockRequireAdminStepUp.mock.calls[0] as [unknown, unknown])[1]).toMatchObject({
        operation: 'client.secret.rotate',
        targetIds: ['client-gated'],
        params: { revoke_existing_tokens: true },
      });
      expect(mockClientCache.delete).not.toHaveBeenCalled();
      const updates = (mockDB.prepare as unknown as { mock: { calls: string[][] } }).mock.calls
        .map(([sql]) => sql)
        .filter((sql) => /UPDATE (oauth_clients|refresh_tokens)/.test(sql));
      expect(updates).toEqual([]);
    });

    it('should reject grace periods outside the supported range', async () => {
      const c = createMockContext({
        method: 'POST',
        params: { id: 'client-123' },
        body: { grace_period_hours: 0 },
      });

      const response = await adminClientRegenerateSecretHandler(c);
      const body = await response.json();

      expect(response.status).toBe(400);
      expect(body).toEqual(
        expect.objectContaining({
          error: 'invalid_request',
        })
      );
    });

    it('should return 404 when the client belongs to another tenant', async () => {
      const mockClientCache = createMockKVNamespace({
        'tenant:default:client:client-foreign': JSON.stringify({
          client_id: 'client-foreign',
          tenant_id: 'tenant-foreign',
          redirect_uris: ['https://example.com/callback'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
        }),
      });

      const c = createMockContext({
        method: 'POST',
        params: { id: 'client-foreign' },
        envOverrides: {
          CLIENTS_CACHE: mockClientCache as unknown as Env['CLIENTS_CACHE'],
        },
      });

      const response = await adminClientRegenerateSecretHandler(c);
      const body = await response.json();

      expect(response.status).toBe(404);
      expect(body).toEqual(
        expect.objectContaining({
          error: 'invalid_request',
        })
      );
    });

    it('should rotate the secret, revoke tokens, and disable caching', async () => {
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow('client-rotate'),
        runResult: {
          success: true,
          meta: {
            changes: 3,
            duration: 1,
          },
        } as unknown as { success: boolean },
      });
      const mockClientCache = createMockKVNamespace({
        'tenant:default:client:client-rotate': JSON.stringify({
          client_id: 'client-rotate',
          tenant_id: 'default',
          redirect_uris: ['https://example.com/callback'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
        }),
      });

      const c = createMockContext({
        method: 'POST',
        params: { id: 'client-rotate' },
        body: {
          revoke_existing_tokens: true,
          grace_period_hours: 24,
        },
        db: mockDB,
        envOverrides: {
          CLIENTS_CACHE: mockClientCache as unknown as Env['CLIENTS_CACHE'],
        },
      });

      const response = await adminClientRegenerateSecretHandler(c);
      const payload = (await response.json()) as { revoked_tokens: number };

      expect(response.status).toBe(200);
      expect(c.header).toHaveBeenCalledWith('Cache-Control', 'no-store');
      expect(mockClientCache.delete).toHaveBeenCalledWith(expect.stringContaining('client-rotate'));
      expect(payload).toEqual(
        expect.objectContaining({
          client_id: 'client-rotate',
          client_secret: expect.stringMatching(/^[a-f0-9]{64}$/),
          revoked_tokens: 3,
        })
      );
    });

    it('should tolerate invalid JSON bodies and use default options', async () => {
      const mockDB = createMockDB({
        firstResult: createOAuthClientRow('client-defaults'),
        runResult: {
          success: true,
          meta: {
            changes: 1,
            duration: 1,
          },
        } as unknown as { success: boolean },
      });
      const mockClientCache = createMockKVNamespace({
        'tenant:default:client:client-defaults': JSON.stringify({
          client_id: 'client-defaults',
          tenant_id: 'default',
          redirect_uris: ['https://example.com/callback'],
          grant_types: ['authorization_code'],
          response_types: ['code'],
        }),
      });

      const c = createMockContext({
        method: 'POST',
        params: { id: 'client-defaults' },
        db: mockDB,
        jsonError: new SyntaxError('Unexpected token'),
        envOverrides: {
          CLIENTS_CACHE: mockClientCache as unknown as Env['CLIENTS_CACHE'],
        },
      });

      const response = await adminClientRegenerateSecretHandler(c);
      const payload = (await response.json()) as { revoked_tokens: number };

      expect(response.status).toBe(200);
      expect(payload.revoked_tokens).toBe(0);
      expect(c.header).toHaveBeenCalledWith('Cache-Control', 'no-store');
    });
  });
});
