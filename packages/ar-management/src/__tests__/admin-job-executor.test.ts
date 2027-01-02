const lifecycleAudit = vi.hoisted(() => ({
  prepare: vi.fn(),
  confirm: vi.fn(),
  dispatch: vi.fn(),
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-emitter', () => ({
  prepareLogIcebergRowWrite: lifecycleAudit.prepare,
}));
vi.mock('@authrim/ar-lib-core/services/admin-audit-receipts', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core/services/admin-audit-receipts')>()),
  confirmAdminAuditReceipt: lifecycleAudit.confirm,
}));
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core';

const {
  mockAdapter,
  mockAdminDb,
  mockTenantCoreAdapter,
  mockTenantPiiAdapter,
  mockTenantMetadataAdapter,
  mockResolveAuthCorePersistenceAdapterFromEnv,
  mockResolveTenantAssignedDatabaseSourcesFromRegistry,
  mockEmitRuntimeLogRecords,
  mockTransition,
  mockReadState,
} = vi.hoisted(() => {
  const adapter = {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn(),
    batch: vi.fn(),
  } satisfies Pick<DatabaseAdapter, 'query' | 'queryOne' | 'execute' | 'batch'>;
  const createRuntimeAdapter = () =>
    ({
      query: vi.fn(),
      queryOne: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(),
      batch: vi.fn(),
      isHealthy: vi.fn(),
      getType: vi.fn(() => 'mock'),
      close: vi.fn(),
    }) satisfies DatabaseAdapter;
  const tenantCoreAdapter = createRuntimeAdapter();
  const tenantPiiAdapter = createRuntimeAdapter();
  const tenantMetadataAdapter = createRuntimeAdapter();
  return {
    mockAdapter: adapter,
    mockTransition: vi.fn(),
    mockReadState: vi.fn(),
    mockAdminDb: {},
    mockTenantCoreAdapter: tenantCoreAdapter,
    mockTenantPiiAdapter: tenantPiiAdapter,
    mockTenantMetadataAdapter: tenantMetadataAdapter,
    mockResolveAuthCorePersistenceAdapterFromEnv: vi.fn(
      async (_env: unknown, partition?: string) =>
        partition === 'management-generic-job-lifecycle' ? tenantMetadataAdapter : adapter
    ),
    mockEmitRuntimeLogRecords: vi
      .fn()
      .mockResolvedValue({ tenantKey: 'tk_test', targetResults: [] }),
    mockResolveTenantAssignedDatabaseSourcesFromRegistry: vi.fn(
      async (_env: unknown, options: { role: string }) => [
        {
          source: options.role === 'tenant_pii' ? tenantPiiAdapter : tenantCoreAdapter,
          dataRole: options.role === 'tenant_pii' ? 'tenant_pii' : 'tenant_core/users',
          residencyPartition: 'default',
          shardId: options.role === 'tenant_pii' ? 'pii-0' : 'core-0',
          bindingRef: options.role === 'tenant_pii' ? 'TENANT_PII_0' : 'TENANT_CORE_0',
          bindingRouteGeneration: 1,
          schemaVersion: 1,
          runtimeGeneration: 1,
        },
      ]
    ),
  };
});

const {
  mockTransitionEndingSessions,
  mockEnqueueSessionEndLogout,
  mockSendSessionEndLogout,
  mockAuditSessionEndLogout,
} = vi.hoisted(() => ({
  mockTransitionEndingSessions: vi.fn(),
  mockEnqueueSessionEndLogout: vi.fn(),
  mockSendSessionEndLogout: vi.fn(),
  mockAuditSessionEndLogout: vi.fn(),
}));

// Each account's transition goes through AccountLifecycleService (tested over the real Core
// schema in account-lifecycle-service-real-sql.test.ts and account-status.test.ts).
const bulkLifecycle = vi.hoisted(() => ({ transition: vi.fn() }));
vi.mock('../account-status', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-status')>()),
  transitionAccountLifecycle: bulkLifecycle.transition,
}));

vi.mock('../session-end-logout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../session-end-logout')>()),
  enqueueSessionEndLogout: mockEnqueueSessionEndLogout,
  sendAdminSessionEndLogout: mockSendSessionEndLogout,
  auditSessionEndLogoutStarted: mockAuditSessionEndLogout,
}));

// Organisations and memberships are read through the job's RBAC stores (tested on separate
// databases in admin-job-rbac.test.ts); here they are all the one mock adapter.
vi.mock('../admin-job-rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../admin-job-rbac')>()),
  jobRBACStores: vi.fn(async () => ({
    metadata: mockAdapter,
    accountOf: async () => mockAdapter,
    accounts: async () => [mockAdapter],
  })),
}));

vi.mock('../log-read-adapter', () => ({
  createLogReadAdapter: () => ({ adapter: mockAdapter }),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    ensureDatabaseAdapter: vi.fn((source, partition) =>
      // The tenant inventory, where a scheduled run reads the tenant's lifecycle state.
      partition === 'management-generic-job-lifecycle'
        ? mockTenantMetadataAdapter
        : partition === 'management-generic-jobs' || source === mockAdminDb
          ? mockAdapter
          : actual.ensureDatabaseAdapter(source, partition)
    ),
    resolveAuthCorePersistenceAdapterFromEnv: mockResolveAuthCorePersistenceAdapterFromEnv,
    resolveTenantAssignedDatabaseSourcesFromRegistry:
      mockResolveTenantAssignedDatabaseSourcesFromRegistry,
    emitRuntimeLogRecords: mockEmitRuntimeLogRecords,
    transitionAccountAuthenticationState: mockTransition,
    transitionAccountAuthenticationStateEndingSessions: mockTransitionEndingSessions,
    readAccountAuthenticationState: mockReadState,
    initializeAccountAuthenticationFromAccount: vi.fn(async () => ({})),
    findCanonicalAccountAuthenticationState: vi.fn(async () => ({
      lifecycle: 'suspended',
      sourceVersionMs: 2000,
    })),
  };
});

import { encryptObjectArtifact } from '@authrim/ar-lib-core';
import {
  isAdminJobAllowedForTenantLifecycle,
  processPendingGenericAdminJobs as processPendingGenericAdminJobsImpl,
  processPendingSessionEndLogoutJobs,
  validateBulkUserUpdateConfig,
} from '../admin-job-executor';

function processPendingGenericAdminJobs(
  env: Record<string, unknown>,
  logger: Parameters<typeof processPendingGenericAdminJobsImpl>[1]
) {
  return processPendingGenericAdminJobsImpl({ DB_ADMIN: mockAdminDb, ...env } as never, logger);
}

function createMockR2Bucket() {
  const objects = new Map<string, string>();
  const put = vi.fn(async (key: string, value: string) => {
    objects.set(key, value);
  });
  const get = vi.fn(async (key: string) => {
    const value = objects.get(key);
    if (value === undefined) return null;
    return {
      text: async () => value,
      writeHttpMetadata: (_headers: Headers) => {},
    } as unknown as R2ObjectBody;
  });
  return {
    objects,
    put,
    bucket: {
      put,
      get,
      delete: vi.fn(),
      list: vi.fn(),
      head: vi.fn(),
      createMultipartUpload: vi.fn(),
      resumeMultipartUpload: vi.fn(),
    } as unknown as R2Bucket,
  };
}

async function sha256Hex(content: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

async function deriveTenantBackupRootKeyHex(
  deploymentRootKeyHex: string,
  tenantId: string,
  keyVersion: number
): Promise<string> {
  const rootBytes = new Uint8Array(
    deploymentRootKeyHex.match(/.{1,2}/gu)?.map((byte) => Number.parseInt(byte, 16)) ?? []
  );
  const material = await crypto.subtle.importKey('raw', rootBytes, 'HKDF', false, ['deriveBits']);
  const derived = await crypto.subtle.deriveBits(
    {
      name: 'HKDF',
      hash: 'SHA-256',
      salt: new TextEncoder().encode('authrim-tenant-backup-root'),
      info: new TextEncoder().encode(`tenant:${tenantId}:backup:v${keyVersion}`),
    },
    material,
    256
  );
  return Array.from(new Uint8Array(derived))
    .map((byte) => byte.toString(16).padStart(2, '0'))
    .join('');
}

describe('generic admin job executor', () => {
  const logger = {
    info: vi.fn(),
    error: vi.fn(),
  };

  beforeEach(() => {
    lifecycleAudit.dispatch.mockReset().mockResolvedValue(undefined);
    lifecycleAudit.confirm.mockReset().mockResolvedValue(undefined);
    lifecycleAudit.prepare
      .mockReset()
      .mockImplementation(
        async (
          _env: unknown,
          _db: unknown,
          input: { tenantId: string; row: { id: string }; eventAt: number }
        ) => ({
          record: {
            event_id: input.row.id,
            source_dataset: 'admin.admin_audit_log',
            payload_hmac: 'a'.repeat(64),
            event_at: input.eventAt,
          },
          statements: [],
          dispatch: lifecycleAudit.dispatch,
        })
      );

    vi.clearAllMocks();
    vi.unstubAllGlobals();
    mockResolveAuthCorePersistenceAdapterFromEnv.mockImplementation(
      async (_env: unknown, partition?: string) =>
        partition === 'management-generic-job-lifecycle' ? mockTenantMetadataAdapter : mockAdapter
    );
    mockAdapter.query.mockReset();
    mockAdapter.query.mockResolvedValue([]);
    mockAdapter.queryOne.mockReset();
    mockAdapter.execute.mockReset();
    mockAdapter.execute.mockResolvedValue({ rowsAffected: 1 });
    mockAdapter.batch.mockReset();
    mockAdapter.batch.mockImplementation(async (statements: unknown[]) =>
      statements.map(() => ({ success: true, rowsAffected: 1 }))
    );
    mockTransition.mockReset();
    mockTransition.mockResolvedValue({ lifecycle: 'suspended' });
    bulkLifecycle.transition.mockReset().mockResolvedValue('taken');
    // A transition that revokes sessions goes through the variant returning the ended sessions.
    mockTransitionEndingSessions.mockReset();
    mockTransitionEndingSessions.mockImplementation(async (env: unknown, input: unknown) => ({
      state: await mockTransition(env, input),
      endedSessionIds: [],
    }));
    mockEnqueueSessionEndLogout.mockReset();
    mockEnqueueSessionEndLogout.mockResolvedValue(['logout-job-1']);
    mockSendSessionEndLogout.mockReset();
    mockSendSessionEndLogout.mockResolvedValue(null);
    mockAuditSessionEndLogout.mockReset();
    mockAuditSessionEndLogout.mockResolvedValue(undefined);
    mockReadState.mockReset();
    mockReadState.mockResolvedValue({ lifecycle: 'active', lifecycleOperationId: 'other' });
    mockEmitRuntimeLogRecords.mockReset();
    mockEmitRuntimeLogRecords.mockResolvedValue({ tenantKey: 'tk_test', targetResults: [] });
    mockTenantCoreAdapter.query.mockReset();
    mockTenantCoreAdapter.queryOne.mockReset();
    mockTenantCoreAdapter.execute.mockReset();
    mockTenantCoreAdapter.queryOne.mockResolvedValue(null);
    mockTenantCoreAdapter.execute.mockResolvedValue({ rowsAffected: 1 });
    mockTenantPiiAdapter.query.mockReset();
    mockTenantCoreAdapter.query.mockResolvedValue([]);
    mockTenantPiiAdapter.query.mockResolvedValue([]);
    mockTenantMetadataAdapter.query.mockReset();
    mockTenantMetadataAdapter.queryOne.mockReset();
    mockTenantMetadataAdapter.execute.mockReset();
    mockTenantMetadataAdapter.queryOne.mockResolvedValue({ lifecycle_state: 'active' });
    mockResolveTenantAssignedDatabaseSourcesFromRegistry.mockClear();
  });

  it('fails closed before job discovery when the dedicated Admin DB is missing', async () => {
    await expect(processPendingGenericAdminJobsImpl({} as never, logger)).rejects.toThrow(
      'management_admin_jobs_database_unavailable'
    );
    expect(mockAdapter.query).not.toHaveBeenCalled();
  });

  it('allows only pre-purge exports while a tenant is deleting', () => {
    expect(isAdminJobAllowedForTenantLifecycle('deleting', 'tenant-database/export')).toBe(true);
    expect(isAdminJobAllowedForTenantLifecycle('deleting', 'reports/generate')).toBe(false);
    expect(isAdminJobAllowedForTenantLifecycle('deleted', 'tenant-database/export')).toBe(false);
  });

  it('records lifecycle-blocked jobs in the deployed error_message column', async () => {
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-blocked',
        tenant_id: 'tenant-a',
        job_type: 'reports/generate',
        status: 'pending',
        progress: null,
        config: '{}',
        created_at: 1,
        tenant_lifecycle_state: 'deleting',
      },
    ]);

    await processPendingGenericAdminJobs({} as never, logger);

    expect(mockAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining('error_message = ?'),
      expect.arrayContaining(['tenant_lifecycle_blocked:deleting'])
    );
    expect(mockAdapter.execute).not.toHaveBeenCalledWith(
      expect.stringContaining(' error = ?'),
      expect.anything()
    );
  });

  describe('the platform bulk_jobs capability', () => {
    const settingsWith = (state: boolean | 'down') =>
      ({
        get: vi.fn(async (key: string) => {
          if (key !== 'settings:platform:tenant-capabilities') return null;
          if (state === 'down') throw new Error('kv down');
          return JSON.stringify({ 'tenant_capabilities.bulk_jobs': state });
        }),
        put: vi.fn(),
        delete: vi.fn(),
        list: vi.fn(),
        getWithMetadata: vi.fn(),
      }) as unknown as KVNamespace;
    const pending = (jobType: string) => ({
      id: `job-${jobType}`,
      tenant_id: 'tenant-a',
      job_type: jobType,
      status: 'pending',
      progress: null,
      config: '{}',
      created_at: 1,
    });
    const claimedAsProcessing = () =>
      mockAdapter.execute.mock.calls.some(([sql]) =>
        String(sql).includes("SET status = 'processing'")
      );
    const blockedWith = (message: string) =>
      mockAdapter.execute.mock.calls.some(
        ([sql, params]) =>
          String(sql).includes("SET status = 'partial_failure'") &&
          (params as unknown[]).includes(message)
      );

    it.each(['reports/generate', 'users/bulk-update'])(
      'ends a queued %s job as blocked, without starting it, while off',
      async (jobType) => {
        mockAdapter.query.mockResolvedValueOnce([pending(jobType)]);
        await processPendingGenericAdminJobs({ SETTINGS: settingsWith(false) }, logger);
        expect(blockedWith('tenant_capability_disabled:bulk_jobs')).toBe(true);
        expect(claimedAsProcessing()).toBe(false);
        // The state a lifecycle block leaves, with its own stage.
        const update = mockAdapter.execute.mock.calls.find(([sql]) =>
          String(sql).includes("SET status = 'partial_failure'")
        );
        expect(JSON.parse((update![1] as string[])[0])).toMatchObject({
          stage: 'blocked_by_tenant_capability',
        });
      }
    );

    it.each(['tenants/lifecycle-validation', 'tenant-database/export'])(
      'does not hold the system job type %s while off',
      async (jobType) => {
        mockAdapter.execute.mockResolvedValue({ rowsAffected: 0 });
        mockAdapter.query.mockResolvedValueOnce([pending(jobType)]);
        await processPendingGenericAdminJobs({ SETTINGS: settingsWith(false) }, logger);
        expect(blockedWith('tenant_capability_disabled:bulk_jobs')).toBe(false);
        expect(claimedAsProcessing()).toBe(true);
      }
    );

    it.each([true, 'down'] as const)('starts a bulk job as before when %s', async (state) => {
      mockAdapter.execute.mockResolvedValue({ rowsAffected: 0 });
      mockAdapter.query.mockResolvedValueOnce([pending('reports/generate')]);
      await processPendingGenericAdminJobs({ SETTINGS: settingsWith(state) }, logger);
      expect(blockedWith('tenant_capability_disabled:bulk_jobs')).toBe(false);
      expect(claimedAsProcessing()).toBe(true);
    });
  });

  it.each([false, true])(
    'completes lifecycle restore validation after probes (dispatch failure=%s)',
    async (dispatchFails) => {
      if (dispatchFails)
        lifecycleAudit.dispatch.mockRejectedValueOnce(new Error('queue unavailable'));
      const r2 = createMockR2Bucket();
      const tenantSettings = JSON.stringify({
        'tenant.allowed_identifiers': 'https://tenant-a.auth.example.com',
      });
      const kv = {
        get: vi.fn(async () => tenantSettings),
        put: vi.fn(async () => undefined),
        delete: vi.fn(async () => undefined),
      };
      const tokenKv = {
        list: vi.fn(async () => ({ keys: [] })),
        get: vi.fn(async () => null),
      };
      mockAdapter.query.mockResolvedValueOnce([
        {
          id: 'job-lifecycle-restore',
          tenant_id: 'tenant-a',
          job_type: 'tenants/lifecycle-validation',
          status: 'pending',
          progress: null,
          config: JSON.stringify({
            command: 'restore-validate',
            validation_kind: 'restore',
            source_state: 'restore_pending',
            target_state: 'active',
            reason: 'restore completed',
            idempotency_key: 'restore-key',
            actor_id: 'admin-1',
          }),
          created_at: 1,
          tenant_lifecycle_state: 'restore_validating',
        },
      ]);
      // The tenant inventory (`env.DB`): a database of its own, with no `admin_jobs` table.
      const inventory = {
        ...mockTenantMetadataAdapter,
        queryOne: vi
          .fn()
          .mockResolvedValueOnce({ id: 'tenant-a', lifecycle_state: 'restore_validating' })
          .mockResolvedValueOnce({ lifecycle_state: 'restore_validating', updated_at: 10 }),
        execute: vi.fn().mockResolvedValue({ rowsAffected: 1 }),
      };
      mockAdapter.queryOne
        .mockResolvedValueOnce({ ok: 1 })
        .mockResolvedValueOnce({
          state_key: 'lifecycle:job-lifecycle-restore',
          scope_id: 'tenant-a',
        })
        .mockResolvedValueOnce({ count: 1 })
        .mockResolvedValueOnce({ id: 'audit-1' })
        // No active deletion, and none accepted since the command; none after the activation.
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null);

      await processPendingGenericAdminJobs(
        {
          BASE_DOMAIN: 'auth.example.com',
          AUTHRIM_CONFIG: kv,
          INITIAL_ACCESS_TOKENS: tokenKv,
          EXPORT_ARTIFACTS: r2.bucket,
          DB_ADMIN: mockTenantCoreAdapter,
          DB: inventory,
        } as never,
        logger
      );

      expect(mockAdapter.execute).toHaveBeenCalledWith(
        expect.stringContaining('completed_at = ?'),
        expect.arrayContaining(['completed'])
      );
      expect(r2.put).toHaveBeenCalledOnce();
      expect(kv.get).toHaveBeenCalledWith('settings:tenant:tenant-a:tenant');
      expect(kv.put).toHaveBeenCalledWith('v1:tenant-exists:tenant-a', 'true', {
        expirationTtl: 3600,
      });
      // Activated only at the version read before the deletion jobs were.
      expect(inventory.execute).toHaveBeenCalledOnce();
      expect(inventory.execute).toHaveBeenCalledWith(
        expect.stringMatching(
          /UPDATE tenants SET lifecycle_state = \?, updated_at = \?\s+WHERE id = \? AND lifecycle_state = \? AND updated_at = \?/
        ),
        ['active', expect.any(Number), 'tenant-a', 'restore_validating', 10]
      );
      const jobReads = mockAdapter.queryOne.mock.calls.filter(([sql]) =>
        String(sql).includes("job_type = 'tenants/delete'")
      );
      // Before the activating write, and once more after it.
      expect(jobReads).toHaveLength(2);
      for (const call of [...inventory.queryOne.mock.calls, ...inventory.execute.mock.calls]) {
        expect(String(call[0])).not.toContain('admin_jobs');
      }
      expect(lifecycleAudit.prepare.mock.calls.at(-1)?.[2]).toMatchObject({
        tenantId: 'tenant-a',
        sourceDataset: 'admin.admin_audit_log',
        row: { action: 'tenant.lifecycle.validation_completed' },
      });
    }
  );

  it('keeps the safe lifecycle state and audits retry when a required probe fails', async () => {
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-lifecycle-failure',
        tenant_id: 'tenant-a',
        job_type: 'tenants/lifecycle-validation',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          command: 'unfreeze',
          validation_kind: 'unfreeze',
          source_state: 'frozen',
          target_state: 'active',
          reason: 'incident resolved',
          idempotency_key: 'unfreeze-key',
          actor_id: 'admin-1',
        }),
        created_at: 1,
        attempt_count: 0,
        max_attempts: 3,
        tenant_lifecycle_state: 'frozen',
      },
    ]);
    mockAdapter.queryOne
      .mockResolvedValueOnce({ id: 'tenant-a', lifecycle_state: 'frozen', updated_at: 1 })
      .mockResolvedValueOnce({ ok: 1 })
      .mockResolvedValueOnce({
        state_key: 'lifecycle:job-lifecycle-failure',
        scope_id: 'tenant-a',
      });

    await processPendingGenericAdminJobs(
      {
        BASE_DOMAIN: 'auth.example.com',
        DB_ADMIN: mockTenantCoreAdapter,
        DB: mockAdminDb,
      } as never,
      logger
    );

    expect(mockAdapter.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('UPDATE tenants SET lifecycle_state = ?'),
      expect.anything()
    );
    expect(mockAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining("SET status = 'pending'"),
      expect.arrayContaining([expect.stringContaining('kv_binding_missing'), 1, 3])
    );
    expect(lifecycleAudit.prepare.mock.calls.at(-1)?.[2]).toMatchObject({
      tenantId: 'tenant-a',
      sourceDataset: 'admin.admin_audit_log',
      row: { action: 'tenant.lifecycle.validation_retry_scheduled' },
    });
  });

  it('exports tenant core and PII tables to encrypted backup artifacts', async () => {
    const { bucket, put } = createMockR2Bucket();
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-backup',
        tenant_id: 'tenant-a',
        job_type: 'tenant-database/export',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          policy: 'deletion_before_purge',
          tables: {
            core: ['identity_accounts'],
            pii: ['account_pii_records', 'subject_identifiers', 'linked_identities'],
          },
          reason: 'tenant deletion pre-purge backup',
        }),
        created_at: 1,
      },
    ]);
    mockTenantCoreAdapter.query.mockResolvedValueOnce([
      { tenant_id: 'tenant-a', id: 'user-1', status: 'active' },
    ]);
    mockTenantPiiAdapter.query.mockResolvedValueOnce([
      { tenant_id: 'tenant-a', user_id: 'user-1', email: 'user@example.test' },
    ]);
    mockTenantPiiAdapter.query.mockResolvedValueOnce([
      { id: 'identifier-1', tenant_id: 'tenant-a', subject_id: 'user-1' },
    ]);
    mockTenantPiiAdapter.query.mockResolvedValueOnce([
      {
        id: 'subject-1',
        tenant_id: 'tenant-a',
        user_id: 'user-1',
        subject: 'pairwise-subject',
      },
    ]);
    mockTenantPiiAdapter.query.mockResolvedValueOnce([
      { id: 'audit-1', tenant_id: 'tenant-a', action: 'pii_accessed' },
    ]);

    await processPendingGenericAdminJobs(
      {
        EXPORT_ARTIFACTS: bucket,
        OBJECT_ENCRYPTION_ROOT_KEY:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      } as never,
      logger
    );

    expect(mockResolveTenantAssignedDatabaseSourcesFromRegistry).toHaveBeenCalledTimes(2);
    expect(mockTenantCoreAdapter.query).toHaveBeenCalledWith(
      'SELECT * FROM identity_accounts WHERE tenant_id = ? LIMIT ?',
      ['tenant-a', 50001]
    );
    expect(mockTenantPiiAdapter.query).toHaveBeenCalledWith(
      'SELECT * FROM account_pii_records WHERE tenant_id = ? LIMIT ?',
      ['tenant-a', 50001]
    );
    expect(mockTenantPiiAdapter.query).toHaveBeenCalledWith(
      'SELECT * FROM subject_identifiers WHERE tenant_id = ? LIMIT ?',
      ['tenant-a', 50001]
    );
    expect(mockTenantPiiAdapter.query).toHaveBeenCalledWith(
      'SELECT * FROM linked_identities WHERE tenant_id = ? LIMIT ?',
      ['tenant-a', 50001]
    );
    expect(put).toHaveBeenCalledWith(
      'exports/tenant-a/tenant-backup/job-backup/core/core-0/identity_accounts.jsonl',
      expect.any(String),
      expect.any(Object)
    );
    expect(put).toHaveBeenCalledWith(
      'exports/tenant-a/tenant-backup/job-backup/pii/pii-0/account_pii_records.jsonl',
      expect.any(String),
      expect.any(Object)
    );
    expect(put).toHaveBeenCalledWith(
      'exports/tenant-a/tenant-backup/job-backup/manifest.json',
      expect.any(String),
      expect.any(Object)
    );
    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    const resultJson = (finalUpdate?.[1] as unknown[])[2] as string;
    expect(JSON.parse(resultJson)).toMatchObject({
      summary: {
        total_tables: 4,
        total_rows: 4,
        policy: 'deletion_before_purge',
        consistency: 'maintenance_read_only',
      },
      manifest: {
        object_key: 'exports/tenant-a/tenant-backup/job-backup/manifest.json',
      },
      table_artifacts: [
        expect.objectContaining({ plane: 'core', table: 'identity_accounts', row_count: 1 }),
        expect.objectContaining({ plane: 'pii', table: 'account_pii_records', row_count: 1 }),
        expect.objectContaining({ plane: 'pii', table: 'subject_identifiers', row_count: 1 }),
        expect.objectContaining({ plane: 'pii', table: 'linked_identities', row_count: 1 }),
      ],
    });
  });

  it('validates tenant backup manifests and table checksums in restore dry-run jobs', async () => {
    const { bucket, objects } = createMockR2Bucket();
    const deploymentRootKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const tenantRootKey = await deriveTenantBackupRootKeyHex(deploymentRootKey, 'tenant-a', 1);
    const tableContent = JSON.stringify({
      tenant_id: 'tenant-a',
      id: 'user-1',
      status: 'active',
    });
    const tableObjectKey =
      'exports/tenant-a/tenant-backup/job-backup/core/core-0/identity_accounts.jsonl';
    const tableEnvelope = await encryptObjectArtifact(tableContent, {
      rootKeyHex: tenantRootKey,
      plane: 'EXPORT_ARTIFACTS',
      keyVersion: 1,
      contentType: 'application/x-ndjson',
      context: {
        tenantId: 'tenant-a',
        objectKey: tableObjectKey,
        objectClass: 'dr_bundle',
      },
    });
    const tablePayload = JSON.stringify(tableEnvelope);
    objects.set(tableObjectKey, tablePayload);

    const tableChecksum = await sha256Hex(tableContent);
    const manifest = {
      version: 2,
      tenant_id: 'tenant-a',
      job_id: 'job-backup',
      runtime_generation: 1,
      export_format: 'jsonl_per_table',
      consistency: 'maintenance_read_only',
      policy: 'manual',
      started_at: '2026-05-16T00:00:00.000Z',
      completed_at: '2026-05-16T00:00:01.000Z',
      retention_days: 30,
      restore_order: [
        {
          plane: 'core',
          data_role: 'tenant_core/users',
          residency_partition: 'default',
          shard_id: 'core-0',
          table: 'identity_accounts',
        },
      ],
      tables: [
        {
          plane: 'core',
          table: 'identity_accounts',
          data_role: 'tenant_core/users',
          residency_partition: 'default',
          shard_id: 'core-0',
          binding_ref: 'TENANT_CORE_0',
          binding_route_generation: 1,
          schema_version: 1,
          row_count: 1,
          plaintext_bytes: new TextEncoder().encode(tableContent).byteLength,
          plaintext_sha256: tableChecksum,
          object_catalog_id: 'catalog-table',
          public_artifact_id: 'oa_table',
          object_key: tableObjectKey,
          chunked: false,
          chunk_count: 1,
        },
      ],
      checksums: {
        whole_export_sha256: await sha256Hex(tableChecksum),
      },
      encryption: {
        envelope: 'application-level',
        plane: 'EXPORT_ARTIFACTS',
        key_version: 1,
        kms: 'deployment_master_secret_hkdf',
        key_scope: 'tenant_backup',
        raw_keys_stored: false,
      },
    };
    const manifestObjectKey = 'exports/tenant-a/tenant-backup/job-backup/manifest.json';
    const manifestContent = JSON.stringify(manifest, null, 2);
    const manifestEnvelope = await encryptObjectArtifact(manifestContent, {
      rootKeyHex: tenantRootKey,
      plane: 'EXPORT_ARTIFACTS',
      keyVersion: 1,
      contentType: 'application/json',
      context: {
        tenantId: 'tenant-a',
        objectKey: manifestObjectKey,
        objectClass: 'dr_bundle',
      },
    });
    const manifestPayload = JSON.stringify(manifestEnvelope);
    objects.set(manifestObjectKey, manifestPayload);

    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-restore-dry-run',
        tenant_id: 'tenant-a',
        job_type: 'tenant-database/restore-dry-run',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          manifest_object_catalog_id: 'catalog-manifest',
          actor_roles: ['ar_super_admin'],
          break_glass_confirmation: 'VALIDATE_TENANT_DATABASE_RESTORE_DRY_RUN',
          reason: 'validate backup before restore planning',
        }),
        created_at: 1,
      },
    ]);
    mockAdapter.queryOne
      .mockResolvedValueOnce({
        id: 'catalog-manifest',
        public_artifact_id: 'oa_manifest',
        tenant_id: 'tenant-a',
        object_class: 'dr_bundle',
        representations_json: JSON.stringify([
          {
            representation: 'canonical_json',
            object_kind: 'single',
            object_index: 0,
            bucket_binding: 'EXPORT_ARTIFACTS',
            object_key: manifestObjectKey,
            key_version: 1,
            checksum_sha256: await sha256Hex(manifestPayload),
          },
        ]),
      })
      .mockResolvedValueOnce({
        id: 'catalog-table',
        public_artifact_id: 'oa_table',
        tenant_id: 'tenant-a',
        object_class: 'dr_bundle',
        representations_json: JSON.stringify([
          {
            representation: 'ndjson_projection',
            object_kind: 'single',
            object_index: 0,
            bucket_binding: 'EXPORT_ARTIFACTS',
            object_key: tableObjectKey,
            key_version: 1,
            checksum_sha256: await sha256Hex(tablePayload),
          },
        ]),
      });

    await processPendingGenericAdminJobs(
      {
        EXPORT_ARTIFACTS: bucket,
        OBJECT_ENCRYPTION_ROOT_KEY: deploymentRootKey,
        OBJECT_ENCRYPTION_KEY_VERSION: '2',
      } as never,
      logger
    );

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    const resultJson = (finalUpdate?.[1] as unknown[])[2] as string;
    expect(JSON.parse(resultJson)).toMatchObject({
      summary: {
        dry_run: true,
        manifest_valid: true,
        total_tables: 1,
        total_rows: 1,
        import_performed: false,
      },
      manifest: {
        object_catalog_id: 'catalog-manifest',
        public_artifact_id: 'oa_manifest',
        source_job_id: 'job-backup',
      },
      table_validations: [
        {
          plane: 'core',
          table: 'identity_accounts',
          row_count: 1,
          checksum_sha256: tableChecksum,
          status: 'valid',
        },
      ],
    });
  });

  it('requires break-glass approval for tenant database restore dry-run jobs', async () => {
    const { bucket } = createMockR2Bucket();
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-restore-dry-run',
        tenant_id: 'tenant-a',
        job_type: 'tenant-database/restore-dry-run',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          manifest_object_catalog_id: 'catalog-manifest',
          actor_roles: ['ar_tenant_admin'],
          break_glass_confirmation: 'VALIDATE_TENANT_DATABASE_RESTORE_DRY_RUN',
          reason: 'validate backup',
        }),
        created_at: 1,
        attempt_count: 0,
        max_attempts: 3,
      },
    ]);

    await processPendingGenericAdminJobs(
      {
        EXPORT_ARTIFACTS: bucket,
        OBJECT_ENCRYPTION_ROOT_KEY:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      } as never,
      logger
    );

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    expect(finalUpdate?.[0]).toEqual(expect.stringContaining("SET status = 'pending'"));
    expect((finalUpdate?.[1] as unknown[])[0]).toContain(
      'tenant_database_restore_dry_run_requires_super_admin'
    );
  });

  it('rejects tenant backup retention outside the configured safety range', async () => {
    const { bucket } = createMockR2Bucket();
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-backup-invalid-retention',
        tenant_id: 'tenant-a',
        job_type: 'tenant-database/export',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          retention_days: 0,
          tables: { core: ['identity_accounts'], pii: [] },
        }),
        created_at: 1,
        attempt_count: 0,
        max_attempts: 3,
      },
    ]);

    await processPendingGenericAdminJobs(
      {
        EXPORT_ARTIFACTS: bucket,
        OBJECT_ENCRYPTION_ROOT_KEY:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      } as never,
      logger
    );

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    expect(finalUpdate?.[0]).toEqual(expect.stringContaining("SET status = 'pending'"));
    expect((finalUpdate?.[1] as unknown[])[0]).toContain('Invalid tenant backup retention_days');
    expect(mockResolveTenantAssignedDatabaseSourcesFromRegistry).not.toHaveBeenCalled();
  });

  it('reserves future tenant backup export formats as fail-closed config values', async () => {
    const { bucket } = createMockR2Bucket();
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-backup-parquet',
        tenant_id: 'tenant-a',
        job_type: 'tenant-database/export',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          export_format: 'parquet',
          tables: { core: ['identity_accounts'], pii: [] },
        }),
        created_at: 1,
        attempt_count: 0,
        max_attempts: 3,
      },
    ]);

    await processPendingGenericAdminJobs(
      {
        EXPORT_ARTIFACTS: bucket,
        OBJECT_ENCRYPTION_ROOT_KEY:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      } as never,
      logger
    );

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    expect(finalUpdate?.[0]).toEqual(expect.stringContaining("SET status = 'pending'"));
    expect((finalUpdate?.[1] as unknown[])[0]).toContain(
      'tenant_database_export_format_not_implemented:parquet'
    );
    expect(mockResolveTenantAssignedDatabaseSourcesFromRegistry).not.toHaveBeenCalled();
  });

  it('reserves temporary database restore validation as a fail-closed dry-run mode', async () => {
    const { bucket } = createMockR2Bucket();
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-restore-temp-db',
        tenant_id: 'tenant-a',
        job_type: 'tenant-database/restore-dry-run',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          manifest_object_catalog_id: 'catalog-manifest',
          validation_mode: 'temporary_database_schema_import',
          actor_roles: ['ar_super_admin'],
          break_glass_confirmation: 'VALIDATE_TENANT_DATABASE_RESTORE_DRY_RUN',
          reason: 'validate future import path',
        }),
        created_at: 1,
        attempt_count: 0,
        max_attempts: 3,
      },
    ]);

    await processPendingGenericAdminJobs(
      {
        EXPORT_ARTIFACTS: bucket,
        OBJECT_ENCRYPTION_ROOT_KEY:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      } as never,
      logger
    );

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    expect(finalUpdate?.[0]).toEqual(expect.stringContaining("SET status = 'pending'"));
    expect((finalUpdate?.[1] as unknown[])[0]).toContain(
      'tenant_database_restore_dry_run_temp_database_import_not_implemented'
    );
  });

  it('tombstones tenant backup artifacts after retention and break-glass approval', async () => {
    const completedAt = Math.floor(Date.now() / 1000) - 40 * 24 * 60 * 60;
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-purge-backup',
        tenant_id: 'tenant-a',
        job_type: 'tenant-database/purge-backup',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          source_export_job_id: 'job-backup',
          actor_roles: ['ar_super_admin'],
          break_glass_confirmation: 'PURGE_TENANT_DATABASE_BACKUP',
          reason: 'retention elapsed',
        }),
        created_at: 1,
        attempt_count: 0,
        max_attempts: 3,
      },
    ]);
    mockAdapter.queryOne.mockResolvedValueOnce({
      id: 'job-backup',
      completed_at: completedAt,
      result: JSON.stringify({
        summary: { retention_days: 30 },
        manifest: {
          object_catalog_id: 'catalog-manifest',
          public_artifact_id: 'oa_manifest',
        },
        table_artifacts: [
          { object_catalog_id: 'catalog-core' },
          { object_catalog_id: 'catalog-pii' },
        ],
      }),
    });

    await processPendingGenericAdminJobs({} as never, logger);

    expect(mockAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE object_catalog'),
      expect.arrayContaining(['catalog-manifest', 'tenant-a'])
    );
    expect(mockAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE object_catalog'),
      expect.arrayContaining(['catalog-core', 'tenant-a'])
    );
    expect(mockAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining('UPDATE object_catalog'),
      expect.arrayContaining(['catalog-pii', 'tenant-a'])
    );
    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    const resultJson = (finalUpdate?.[1] as unknown[])[2] as string;
    expect(JSON.parse(resultJson)).toMatchObject({
      summary: {
        tombstoned_catalogs: 3,
        source_export_job_id: 'job-backup',
        retention_days: 30,
        physical_purge_deferred_to_object_artifact_cleanup: true,
      },
    });
  });

  it('rejects tenant backup purge before retention has elapsed', async () => {
    const completedAt = Math.floor(Date.now() / 1000) - 2 * 24 * 60 * 60;
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-purge-backup',
        tenant_id: 'tenant-a',
        job_type: 'tenant-database/purge-backup',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          source_export_job_id: 'job-backup',
          actor_roles: ['ar_super_admin'],
          break_glass_confirmation: 'PURGE_TENANT_DATABASE_BACKUP',
          reason: 'too early',
        }),
        created_at: 1,
        attempt_count: 0,
        max_attempts: 3,
      },
    ]);
    mockAdapter.queryOne.mockResolvedValueOnce({
      id: 'job-backup',
      completed_at: completedAt,
      result: JSON.stringify({
        summary: { retention_days: 30 },
        manifest: { object_catalog_id: 'catalog-manifest' },
        table_artifacts: [{ object_catalog_id: 'catalog-core' }],
      }),
    });

    await processPendingGenericAdminJobs({} as never, logger);

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    expect(finalUpdate?.[0]).toEqual(expect.stringContaining("SET status = 'pending'"));
    expect((finalUpdate?.[1] as unknown[])[0]).toContain(
      'tenant_database_backup_purge_retention_not_elapsed'
    );
  });

  it('runs logout jobs every minute, apart from the other admin jobs', async () => {
    mockAdapter.query.mockResolvedValue([]);
    await processPendingSessionEndLogoutJobs({ DB_ADMIN: mockAdminDb } as never, logger);
    const [logoutSql, logoutParams] = mockAdapter.query.mock.calls.at(-1)! as [string, unknown[]];
    expect(logoutSql).toContain('LIMIT ?');
    expect(logoutParams).toContain('users/session-end-logout');
    expect(logoutParams.at(-1)).toBe(25);

    await processPendingGenericAdminJobs({} as never, logger);
    const [, genericParams] = mockAdapter.query.mock.calls.at(-1)! as [string, unknown[]];
    expect(genericParams).toContain('users/bulk-update');
    expect(genericParams).not.toContain('users/session-end-logout');
    expect(genericParams.at(-1)).toBe(5);
  });

  it('clears the run time when it claims a job, so no other run claims it too', async () => {
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-1',
        tenant_id: 'tenant-a',
        job_type: 'users/bulk-update',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          fields: ['status'],
          values: { status: 'suspended' },
          filter: { lifecycle_state: 'active' },
          dry_run: true,
        }),
        created_at: 1,
        next_run_at: 1,
      },
    ]);
    mockAdapter.queryOne.mockResolvedValue({ count: 1 });

    await processPendingGenericAdminJobs({} as never, logger);

    const [claimSql] = mockAdapter.execute.mock.calls[0] as [string];
    expect(claimSql).toContain("SET status = 'processing'");
    expect(claimSql).toContain('next_run_at = NULL');
  });

  it('keeps bulk user update jobs processing across chunks', async () => {
    mockAdapter.query
      .mockResolvedValueOnce([
        {
          id: 'job-1',
          tenant_id: 'tenant-a',
          job_type: 'users/bulk-update',
          status: 'pending',
          progress: null,
          config: JSON.stringify({
            fields: ['status'],
            values: { status: 'suspended' },
            filter: { lifecycle_state: 'active' },
            batch_size: 2,
          }),
          created_at: 1,
        },
      ])
      .mockResolvedValueOnce([{ id: 'user-1' }, { id: 'user-2' }]);
    mockAdapter.queryOne.mockResolvedValue({ count: 3 });
    mockAdapter.execute.mockResolvedValue({ rowsAffected: 2 });

    await processPendingGenericAdminJobs({} as never, logger);

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    expect(finalUpdate?.[0]).toEqual(expect.stringContaining("SET status = 'processing'"));
    expect(finalUpdate?.[1]).toEqual(
      expect.arrayContaining([
        expect.stringContaining('"processed":2'),
        expect.any(Number),
        expect.any(Number),
        'job-1',
        'tenant-a',
      ])
    );
  });

  it('completes only once the cursor passes the last target, as targets leave the filter', async () => {
    // A job of 3 accounts in chunks of 2: after the first chunk only one account still matches
    // the filter (the count drops), yet the job goes on until no target is left.
    mockAdapter.query
      .mockResolvedValueOnce([
        {
          id: 'job-1',
          tenant_id: 'tenant-a',
          job_type: 'users/bulk-update',
          status: 'processing',
          progress: JSON.stringify({
            total: 3,
            processed: 2,
            succeeded: 2,
            failed: 0,
            cursor: 'user-2',
          }),
          config: JSON.stringify({
            fields: ['status'],
            values: { status: 'suspended' },
            filter: { lifecycle_state: 'active' },
            batch_size: 2,
          }),
          created_at: 1,
        },
      ])
      .mockResolvedValueOnce([{ id: 'user-3' }])
      .mockResolvedValue([{ id: 'user-3' }]);
    mockAdapter.queryOne.mockResolvedValue({ count: 1 });

    await processPendingGenericAdminJobs({} as never, logger);

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1)!;
    expect(finalUpdate[0]).toEqual(
      expect.stringContaining('SET status = ?, progress = ?, result = ?')
    );
    // The job's count stays the one it started with.
    expect(String((finalUpdate[1] as unknown[])[1])).toContain('"total":3');
    expect(String((finalUpdate[1] as unknown[])[1])).toContain('"processed":3');
  });

  const bulkJob = (config: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
    id: 'job-1',
    tenant_id: 'tenant-a',
    job_type: 'users/bulk-update',
    status: 'pending',
    progress: null,
    config: JSON.stringify(config),
    created_at: 1,
    ...extra,
  });

  it('claims and completes a bulk user update, each account through the lifecycle service', async () => {
    mockAdapter.query
      .mockResolvedValueOnce([
        bulkJob({
          fields: ['status'],
          values: { status: 'suspended' },
          filter: { lifecycle_state: 'active' },
          dry_run: false,
        }),
      ])
      .mockResolvedValueOnce([{ id: 'user-1' }]);
    mockAdapter.queryOne.mockResolvedValue({ count: 1 });

    await processPendingGenericAdminJobs({} as never, logger);

    expect(mockAdapter.execute).toHaveBeenNthCalledWith(
      1,
      expect.stringContaining("SET status = 'processing'"),
      expect.arrayContaining(['job-1', 'tenant-a'])
    );
    // This job's transition (its version and an operation per account): Core decides, the
    // authentication state follows.
    expect(bulkLifecycle.transition).toHaveBeenCalledWith(
      expect.anything(),
      mockAdapter,
      expect.objectContaining({
        tenantId: 'tenant-a',
        userId: 'user-1',
        lifecycle: 'suspended',
        status: 'suspended',
        versionMs: 1000,
        operationId: 'bulk-job:job-1:user-1',
        metadataPatch: { suspended_at: 1, suspended_until: null },
      })
    );
    // No account SQL of its own (no json_set): the service owns the account row.
    expect(mockAdapter.batch).not.toHaveBeenCalled();
    // Selection also finds the accounts this job already changed, by portable text match.
    const [selectSql, selectParams] = mockAdapter.query.mock.calls[1] as [string, unknown[]];
    expect(selectSql).not.toContain('json_extract');
    expect(selectSql).toContain('metadata_json LIKE ?');
    expect(selectParams).toContain('%"lifecycle_operation_id":"bulk-job:job-1:');
    expect(mockAdapter.execute).toHaveBeenLastCalledWith(
      expect.stringContaining('SET status = ?, progress = ?, result = ?'),
      expect.arrayContaining([
        'completed',
        expect.any(String),
        expect.any(String),
        'job-1',
        'tenant-a',
      ])
    );
  });

  it('tells the relying parties of the sessions a suspending bulk job ended', async () => {
    mockAdapter.query
      .mockResolvedValueOnce([
        bulkJob({ fields: ['status'], values: { status: 'suspended' }, dry_run: false }),
      ])
      .mockResolvedValueOnce([{ id: 'user-1' }, { id: 'user-2' }]);
    mockAdapter.queryOne.mockResolvedValue({ count: 2 });
    bulkLifecycle.transition.mockImplementation(
      async (
        _env: unknown,
        _adapter: unknown,
        input: { userId: string; onSessionsEnded?: (ids: string[]) => void }
      ) => {
        input.onSessionsEnded?.([`${input.userId}-session`]);
        return 'taken';
      }
    );

    await processPendingGenericAdminJobs({} as never, logger);

    const sessions = [
      { userId: 'user-1', sessionId: 'user-1-session' },
      { userId: 'user-2', sessionId: 'user-2-session' },
    ];
    const trigger = { action: 'bulk_user_update', operationId: 'job-1' };
    expect(mockEnqueueSessionEndLogout).toHaveBeenCalledTimes(1);
    expect(mockEnqueueSessionEndLogout).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant-a',
      sessions,
      trigger,
    });
    expect(mockSendSessionEndLogout).not.toHaveBeenCalled();
    expect(mockAuditSessionEndLogout).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant-a',
      sessions,
      trigger,
      jobIds: ['logout-job-1'],
    });
  });

  it('sends the downstream logout at once when it cannot be kept as jobs', async () => {
    mockAdapter.query
      .mockResolvedValueOnce([bulkJob({ fields: ['status'], values: { status: 'suspended' } })])
      .mockResolvedValueOnce([{ id: 'user-1' }]);
    mockAdapter.queryOne.mockResolvedValue({ count: 1 });
    bulkLifecycle.transition.mockImplementation(
      async (_e: unknown, _a: unknown, input: { onSessionsEnded?: (ids: string[]) => void }) => {
        input.onSessionsEnded?.(['session-1']);
        return 'taken';
      }
    );
    mockEnqueueSessionEndLogout.mockRejectedValueOnce(new Error('admin database unavailable'));

    await processPendingGenericAdminJobs({} as never, logger);

    expect(mockSendSessionEndLogout).toHaveBeenCalledWith(expect.anything(), {
      tenantId: 'tenant-a',
      sessions: [{ userId: 'user-1', sessionId: 'session-1' }],
      trigger: { action: 'bulk_user_update', operationId: 'job-1' },
    });
  });

  it('still tells the relying parties when another account of the batch fails', async () => {
    mockAdapter.query
      .mockResolvedValueOnce([bulkJob({ fields: ['status'], values: { status: 'locked' } })])
      .mockResolvedValueOnce([{ id: 'user-1' }, { id: 'user-2' }]);
    mockAdapter.queryOne.mockResolvedValue({ count: 2 });
    bulkLifecycle.transition.mockImplementation(
      async (
        _e: unknown,
        _a: unknown,
        input: { userId: string; onSessionsEnded?: (ids: string[]) => void }
      ) => {
        if (input.userId === 'user-2') throw new Error('database unavailable');
        input.onSessionsEnded?.(['session-1']);
        return 'taken';
      }
    );

    await processPendingGenericAdminJobs({} as never, logger);

    expect(mockEnqueueSessionEndLogout).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sessions: [{ userId: 'user-1', sessionId: 'session-1' }] })
    );
  });

  it('activates with a numeric is_active at its stored version; refused and superseded count as failed', async () => {
    mockAdapter.query
      .mockResolvedValueOnce([
        bulkJob({
          fields: ['is_active'],
          values: { is_active: 1 },
          lifecycle_version_ms: 1_800_000_000_123,
        }),
      ])
      .mockResolvedValueOnce([{ id: 'user-1' }, { id: 'user-2' }, { id: 'user-3' }]);
    mockAdapter.queryOne.mockResolvedValue({ count: 3 });
    const { AccountLifecycleError } = await import('@authrim/ar-lib-core');
    bulkLifecycle.transition.mockImplementation(
      async (_e: unknown, _a: unknown, input: { userId: string }) => {
        if (input.userId === 'user-2') return 'superseded';
        if (input.userId === 'user-3')
          throw new AccountLifecycleError('account_lifecycle_terminal');
        return 'taken';
      }
    );

    await processPendingGenericAdminJobs({} as never, logger);

    expect(bulkLifecycle.transition).toHaveBeenCalledWith(
      expect.anything(),
      mockAdapter,
      expect.objectContaining({
        lifecycle: 'active',
        status: 'active',
        versionMs: 1_800_000_000_123,
        revokeSessions: false,
      })
    );
    expect(mockEnqueueSessionEndLogout).not.toHaveBeenCalled();
    const completion = mockAdapter.execute.mock.calls.at(-1)!;
    expect(String((completion[1] as unknown[])[1])).toContain('"failed":2');
    expect(String((completion[1] as unknown[])[1])).toContain('"succeeded":1');
  });

  it('leaves the job to retry when an account fails for another reason', async () => {
    mockAdapter.query
      .mockResolvedValueOnce([bulkJob({ fields: ['status'], values: { status: 'locked' } })])
      .mockResolvedValueOnce([{ id: 'user-1' }]);
    mockAdapter.queryOne.mockResolvedValue({ count: 1 });
    bulkLifecycle.transition.mockRejectedValue(new Error('account_lifecycle_unavailable'));

    await processPendingGenericAdminJobs({} as never, logger);

    const last = mockAdapter.execute.mock.calls.at(-1)!;
    expect(String(last[0])).not.toContain("'completed'");
    expect(last[1]).not.toContain('completed');
  });

  it('refuses a bulk update setting more than one status field', () => {
    expect(() =>
      validateBulkUserUpdateConfig({
        fields: ['status', 'is_active'],
        values: { status: 'active', is_active: true },
      })
    ).toThrow('exactly one field');
  });

  it('generates a tenant-scoped report result', async () => {
    mockAdapter.query
      .mockResolvedValueOnce([
        {
          id: 'job-2',
          tenant_id: 'tenant-a',
          job_type: 'reports/generate',
          status: 'pending',
          progress: null,
          config: JSON.stringify({
            type: 'user_activity',
            from_date: '2026-01-01T00:00:00.000Z',
            to_date: '2026-01-31T00:00:00.000Z',
            format: 'json',
          }),
          created_at: 1,
        },
      ])
      .mockResolvedValueOnce([{ status: 'active', count: 7 }]);

    await processPendingGenericAdminJobs({} as never, logger);

    expect(mockAdapter.query).toHaveBeenLastCalledWith(
      expect.stringContaining('FROM identity_accounts'),
      ['tenant-a', expect.any(Number), expect.any(Number)]
    );
    expect(mockAdapter.execute).toHaveBeenLastCalledWith(
      expect.stringContaining('SET status = ?, progress = ?, result = ?'),
      expect.arrayContaining([
        'completed',
        expect.any(String),
        expect.any(String),
        'job-2',
        'tenant-a',
      ])
    );
  });

  it('materializes generic job results when artifact delivery is requested', async () => {
    const { bucket, put } = createMockR2Bucket();
    mockAdapter.query
      .mockResolvedValueOnce([
        {
          id: 'job-2',
          tenant_id: 'tenant-a',
          job_type: 'reports/generate',
          status: 'pending',
          progress: null,
          config: JSON.stringify({
            type: 'user_activity',
            from_date: '2026-01-01T00:00:00.000Z',
            to_date: '2026-01-31T00:00:00.000Z',
            format: 'json',
            result_delivery: 'artifact',
          }),
          created_at: 1,
        },
      ])
      .mockResolvedValueOnce([{ status: 'active', count: 7 }]);

    await processPendingGenericAdminJobs(
      {
        EXPORT_ARTIFACTS: bucket,
        OBJECT_ENCRYPTION_ROOT_KEY:
          '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef',
      } as never,
      logger
    );

    expect(put).toHaveBeenCalledWith(
      'exports/tenant-a/admin-jobs/reports-generate/job-2/result.json',
      expect.any(String),
      expect.any(Object)
    );
    expect(mockAdapter.execute).toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO object_catalog'),
      expect.arrayContaining(['tenant-a', 'admin_job_result'])
    );
    expect(mockAdapter.execute).toHaveBeenLastCalledWith(
      expect.stringContaining('object_catalog_id = COALESCE'),
      expect.arrayContaining([
        'completed',
        expect.any(String),
        expect.any(String),
        expect.any(String),
      ])
    );
  });

  it('schedules retry with backoff when a generic job fails before max attempts', async () => {
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-5',
        tenant_id: 'tenant-a',
        job_type: 'reports/generate',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          type: 'user_activity',
          from_date: 'not-a-date',
          to_date: '2026-01-31T00:00:00.000Z',
        }),
        created_at: 1,
        attempt_count: 0,
        max_attempts: 3,
      },
    ]);

    await processPendingGenericAdminJobs({} as never, logger);

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    expect(finalUpdate?.[0]).toEqual(expect.stringContaining("SET status = 'pending'"));
    expect(finalUpdate?.[1]).toEqual(
      expect.arrayContaining([expect.stringContaining('Invalid report date'), 1, 3])
    );
    expect(logger.error).toHaveBeenCalledWith(
      'Generic admin job retry scheduled',
      expect.objectContaining({
        attempt_count: 1,
        max_attempts: 3,
        next_run_at: expect.any(Number),
      }),
      expect.any(Error)
    );
  });

  it('dead-letters generic jobs when max attempts are exhausted', async () => {
    mockAdapter.query.mockResolvedValueOnce([
      {
        id: 'job-6',
        tenant_id: 'tenant-a',
        job_type: 'reports/generate',
        status: 'pending',
        progress: null,
        config: JSON.stringify({
          type: 'user_activity',
          from_date: 'not-a-date',
          to_date: '2026-01-31T00:00:00.000Z',
        }),
        created_at: 1,
        attempt_count: 2,
        max_attempts: 3,
      },
    ]);

    await processPendingGenericAdminJobs({} as never, logger);

    const finalUpdate = mockAdapter.execute.mock.calls.at(-1);
    expect(finalUpdate?.[0]).toEqual(expect.stringContaining("SET status = 'failed'"));
    expect(finalUpdate?.[1]).toEqual(
      expect.arrayContaining([
        expect.stringContaining('Invalid report date'),
        expect.any(String),
        3,
        3,
      ])
    );
    const resultJson = (finalUpdate?.[1] as unknown[])[1] as string;
    expect(JSON.parse(resultJson)).toMatchObject({
      summary: { failed: 1, attempts: 3 },
      logs: [{ level: 'error', code: 'job_processor_error' }],
    });
  });
});
