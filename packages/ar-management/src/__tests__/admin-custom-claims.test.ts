/**
 * Custom Claim Schemas Admin API Tests
 *
 * Tests for custom claim schema management endpoints:
 * - GET /api/admin/custom-claims - List schemas
 * - POST /api/admin/custom-claims - Create schema
 * - GET /api/admin/custom-claims/reserved-names - Reserved names
 * - GET /api/admin/custom-claims/stats - Statistics
 * - GET /api/admin/custom-claims/:id - Get schema
 * - PUT /api/admin/custom-claims/:id - Update schema
 * - DELETE /api/admin/custom-claims/:id - Delete schema (2-phase)
 * - PATCH /api/admin/custom-claims/:id/rename - Rename field_key (2-phase)
 * - POST /api/admin/custom-claims/:id/retry - Retry failed operation
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { resolveTenantAssignedDatabaseSourcesFromRegistry } from '@authrim/ar-lib-core';
import { runSamlDrCoveredOperation } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';

// Mock ar-lib-core
const mockGenerateId = vi.fn().mockReturnValue('test-id-123');
const mockSchemaHistoryRecordChange = vi.fn().mockResolvedValue(undefined);
const mockGetRequiredCustomClaimViolationStatuses = vi.fn();
const mockCountUsersWithNonPiiCustomClaimData = vi.fn(async (_db: unknown, _tenantId: string) => {
  const rows = await mockDbQuery('COUNT_NON_PII_USERS');
  return rows[0]?.count || 0;
});
const mockCountUsersWithPiiCustomClaimData = vi.fn(async (_dbPii: unknown, _tenantId: string) => {
  const rows = await mockPiiQuery('COUNT_PII_USERS');
  return rows[0]?.count || 0;
});
const mockListNonPiiFieldUsage = vi.fn(async (_db: unknown, _tenantId: string) => {
  const rows = await mockDbQuery('LIST_NON_PII_FIELD_USAGE');
  return rows.map((row: { field_name: string; count: number }) => ({
    fieldName: row.field_name,
    count: row.count,
  }));
});
const mockCountUsersWithNonPiiFieldData = vi.fn(
  async (_db: unknown, _tenantId: string, fieldKey: string) => {
    const rows = await mockDbQuery('COUNT_NON_PII_FIELD_USERS', fieldKey);
    return rows[0]?.count || 0;
  }
);
const mockCountUsersWithPiiFieldData = vi.fn(
  async (_db: unknown, _tenantId: string, fieldKey: string) => {
    const rows = await mockPiiQuery('COUNT_PII_FIELD_USERS', fieldKey);
    return rows[0]?.count || 0;
  }
);
const mockDeleteStoredCustomClaimData = vi.fn(
  async ({ fieldKey, isPii }: { fieldKey: string; isPii: boolean }) => {
    if (!isPii) {
      const result = await mockDbExecute(
        'DELETE FROM user_custom_fields WHERE tenant_id = ? AND field_name = ?',
        ['test-tenant', fieldKey]
      );
      return {
        affectedUsers: result?.rowsAffected || 0,
        processedUsers: result?.rowsAffected || 0,
        failedUsers: 0,
      };
    }

    const batch = await mockPiiQuery('SCAN_PII_DELETE', fieldKey);
    let affectedUsers = 0;
    let failedUsers = 0;

    for (const row of batch) {
      try {
        const attrs = JSON.parse(row.custom_attributes_json);
        if (fieldKey in attrs) {
          delete attrs[fieldKey];
          await mockPiiExecute(
            'UPDATE users_pii SET custom_attributes_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
            [JSON.stringify(attrs), 0, row.id, 'test-tenant']
          );
          affectedUsers++;
        }
      } catch {
        failedUsers++;
      }
    }

    return {
      affectedUsers,
      processedUsers: batch.length,
      failedUsers,
    };
  }
);
const mockRenameStoredCustomClaimData = vi.fn(
  async ({ oldKey, newKey, isPii }: { oldKey: string; newKey: string; isPii: boolean }) => {
    if (!isPii) {
      const result = await mockDbExecute(
        'UPDATE user_custom_fields SET field_name = ? WHERE tenant_id = ? AND field_name = ?',
        [newKey, 'test-tenant', oldKey]
      );
      return {
        affectedUsers: result?.rowsAffected || 0,
        processedUsers: result?.rowsAffected || 0,
        failedUsers: 0,
      };
    }

    const batch = await mockPiiQuery('SCAN_PII_RENAME', oldKey, newKey);
    let affectedUsers = 0;
    let failedUsers = 0;

    for (const row of batch) {
      try {
        const attrs = JSON.parse(row.custom_attributes_json);
        if (oldKey in attrs && !(newKey in attrs)) {
          attrs[newKey] = attrs[oldKey];
          delete attrs[oldKey];
          await mockPiiExecute(
            'UPDATE users_pii SET custom_attributes_json = ?, updated_at = ? WHERE id = ? AND tenant_id = ?',
            [JSON.stringify(attrs), 0, row.id, 'test-tenant']
          );
          affectedUsers++;
        }
      } catch {
        failedUsers++;
      }
    }

    return {
      affectedUsers,
      processedUsers: batch.length,
      failedUsers,
    };
  }
);

vi.mock('../account-lifecycle-audit', async () =>
  (await import('./helpers/test-lifecycle-audit')).lifecycleAuditModuleMock()
);
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  const selectMockAdapter = (db: unknown) => {
    const query = db === mockPiiDb ? mockPiiQuery : mockDbQuery;
    const execute = db === mockPiiDb ? mockPiiExecute : mockDbExecute;

    const queryOne = vi.fn(async (sql: string, params?: unknown[]) => {
      const rows = await query(sql, params);
      return Array.isArray(rows) ? (rows[0] ?? null) : null;
    });

    if (db === mockPiiDb) {
      return {
        query,
        queryOne,
        execute,
        transaction: vi.fn(),
        batch: vi.fn(),
        isHealthy: vi.fn().mockResolvedValue(true),
        getType: vi.fn().mockReturnValue('mock'),
        close: vi.fn(),
      };
    }

    return {
      query,
      queryOne,
      execute,
      transaction: vi.fn(),
      batch: vi.fn(),
      isHealthy: vi.fn().mockResolvedValue(true),
      getType: vi.fn().mockReturnValue('mock'),
      close: vi.fn(),
    };
  };

  return {
    ...actual,
    generateId: (...args: unknown[]) => mockGenerateId(...args),
    createAuditLogFromContext: vi.fn(),
    getTenantIdFromContext: vi.fn().mockReturnValue('test-tenant'),
    ensureDatabaseAdapter: vi.fn().mockImplementation((db: unknown) => selectMockAdapter(db)),
    countUsersWithNonPiiCustomClaimData: (db: unknown, tenantId: string) =>
      mockCountUsersWithNonPiiCustomClaimData(db, tenantId),
    countUsersWithPiiCustomClaimData: (dbPii: unknown, tenantId: string) =>
      mockCountUsersWithPiiCustomClaimData(dbPii, tenantId),
    listNonPiiFieldUsage: (db: unknown, tenantId: string) => mockListNonPiiFieldUsage(db, tenantId),
    countUsersWithNonPiiFieldData: (db: unknown, tenantId: string, fieldKey: string) =>
      mockCountUsersWithNonPiiFieldData(db, tenantId, fieldKey),
    countUsersWithPiiFieldData: (db: unknown, tenantId: string, fieldKey: string) =>
      mockCountUsersWithPiiFieldData(db, tenantId, fieldKey),
    deleteStoredCustomClaimData: (params: {
      db: unknown;
      dbPii?: unknown;
      tenantId: string;
      fieldKey: string;
      isPii: boolean;
    }) => mockDeleteStoredCustomClaimData(params),
    renameStoredCustomClaimData: (params: {
      db: unknown;
      dbPii?: unknown;
      tenantId: string;
      oldKey: string;
      newKey: string;
      isPii: boolean;
    }) => mockRenameStoredCustomClaimData(params),
    D1Adapter: vi.fn().mockImplementation(function (opts: { db: unknown }) {
      return selectMockAdapter(opts.db);
    }),
    resolveCustomClaimRuntimeSourcesFromEnv: vi.fn(async (env: Partial<Env>) => ({
      schemaDb: env.DB,
      nonPiiDb: env.DB,
      piiDb: env.DB_PII ?? null,
    })),
    resolveTenantAssignedDatabaseSourcesFromRegistry: vi.fn(
      async (env: Partial<Env>, options: { role: string }) => [
        { source: options.role === 'tenant_pii' ? env.DB_PII : env.DB },
      ]
    ),
    CustomClaimSchemaHistoryManager: vi
      .fn()
      .mockImplementation(function MockCustomClaimSchemaHistoryManager() {
        return {
          recordChange: mockSchemaHistoryRecordChange,
        };
      }),
    getRequiredCustomClaimViolationStatuses: (...args: unknown[]) =>
      mockGetRequiredCustomClaimViolationStatuses(...args),
    CanonicalRuntimeUserStore: class {
      async findById(userId: string) {
        const rows = await mockPiiQuery('CANONICAL_RUNTIME_USER_PREVIEW', userId);
        const row = Array.isArray(rows) ? rows[0] : null;
        if (!row) {
          return null;
        }
        return {
          id: userId,
          email: row.email ?? null,
          name: row.name ?? null,
        };
      }
    },
  };
});

import {
  adminCustomClaimsListHandler,
  adminCustomClaimCreateHandler,
  adminCustomClaimPresetsListHandler,
  adminCustomClaimPresetApplyHandler,
  adminCustomClaimsReservedNamesHandler,
  adminCustomClaimsStatsHandler,
  adminCustomClaimRequiredViolationsDetectHandler,
  adminCustomClaimGetHandler,
  adminCustomClaimUpdateHandler,
  adminCustomClaimDeleteHandler,
  adminCustomClaimRenameHandler,
  adminCustomClaimRetryHandler,
} from '../admin-custom-claims';

// Admin operations are recorded through the forwarding shim (see the helper).
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));

// =============================================================================
// Mocks
// =============================================================================

const mockDbQuery = vi.fn();
const mockDbExecute = vi.fn();
const mockPiiQuery = vi.fn();
const mockPiiExecute = vi.fn();
const mockPiiDb = Symbol('PII_DB');

function createMockDatabaseAdapter(query: typeof mockDbQuery, execute: typeof mockDbExecute) {
  return {
    query,
    queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
      const rows = await query(sql, params);
      return Array.isArray(rows) ? (rows[0] ?? null) : null;
    }),
    execute,
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn().mockResolvedValue(true),
    getType: vi.fn().mockReturnValue('mock'),
    close: vi.fn(),
  };
}

function createMockKV(): KVNamespace & { _store: Map<string, string> } {
  const store = new Map<string, string>();
  return {
    _store: store,
    get: vi.fn().mockImplementation(async (key: string) => store.get(key) ?? null),
    put: vi.fn().mockImplementation(async (key: string, value: string) => {
      store.set(key, value);
    }),
    delete: vi.fn().mockImplementation(async (key: string) => {
      store.delete(key);
    }),
    list: vi.fn().mockResolvedValue({ keys: [] }),
    getWithMetadata: vi.fn().mockResolvedValue({ value: null, metadata: null }),
  } as unknown as KVNamespace & { _store: Map<string, string> };
}

function createMockContext(options: {
  method?: string;
  params?: Record<string, string>;
  query?: Record<string, string>;
  body?: Record<string, unknown>;
  kv?: KVNamespace;
}) {
  const mockKV = options.kv ?? createMockKV();

  const contextStore = new Map<string, unknown>([
    ['tenantId', 'test-tenant'],
    ['adminAuth', { userId: 'admin-1', authMethod: 'password' }],
  ]);

  const c = {
    req: {
      method: options.method || 'GET',
      param: vi.fn().mockImplementation((name: string) => options.params?.[name]),
      query: vi.fn().mockImplementation((name: string) => options.query?.[name]),
      json: vi.fn().mockResolvedValue(options.body ?? {}),
      header: vi.fn().mockReturnValue(null),
    },
    env: {
      DB: createMockDatabaseAdapter(mockDbQuery, mockDbExecute),
      DB_PII: mockPiiDb,
      SETTINGS: mockKV,
      AUTHRIM_CONFIG: mockKV,
    } as unknown as Env,
    json: vi.fn((body, status = 200) => new Response(JSON.stringify(body), { status })),
    get: vi.fn((key: string) => contextStore.get(key)),
    set: vi.fn((key: string, value: unknown) => contextStore.set(key, value)),
  } as any;

  contextStore.set('tenantMetadataContext', {
    tenantId: 'test-tenant',
    coreDb: c.env.DB,
    route: {},
  });

  return c;
}

async function getResponseData(response: Response | void): Promise<{ body: any; status: number }> {
  if (!response) return { body: null, status: 200 };
  const text = await response.text();
  try {
    return { body: JSON.parse(text), status: response.status };
  } catch {
    return { body: text, status: response.status };
  }
}

function createSchemaRow(
  overrides: Partial<Record<string, unknown>> = {}
): Record<string, unknown> {
  return {
    id: 'schema-1',
    tenant_id: 'test-tenant',
    field_key: 'employee_id',
    display_label: 'Employee ID',
    field_type: 'string',
    cardinality: 'single',
    is_pii: 0,
    is_required: 0,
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
    created_by: 'admin-1',
    created_at: 1700000000,
    updated_at: 1700000000,
    ...overrides,
  };
}

// =============================================================================
// Tests
// =============================================================================

describe('Custom Claims Admin API', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockDbQuery.mockReset();
    mockDbExecute.mockReset();
    mockDbExecute.mockResolvedValue({ success: true, rowsAffected: 1 });
    mockPiiQuery.mockReset();
    mockPiiExecute.mockReset();
    mockPiiExecute.mockResolvedValue({ success: true, rowsAffected: 1 });
    mockGenerateId.mockReturnValue('test-id-123');
    mockSchemaHistoryRecordChange.mockReset();
    mockSchemaHistoryRecordChange.mockResolvedValue(undefined);
    mockGetRequiredCustomClaimViolationStatuses.mockReset();
  });

  it.each(['delete', 'rename'] as const)(
    'keeps DR admission while a sibling store finishes after a %s failure',
    async (operation) => {
      let finishDelayedWrite!: () => void;
      const delayedWrite = new Promise<void>((resolve) => {
        finishDelayedWrite = resolve;
      });
      const delayedStarted = vi.fn();
      const delayedCommitted = vi.fn();
      const handlerFinished = vi.fn();
      const failure = new Error('synthetic_custom_claim_failure');
      mockDbQuery.mockResolvedValueOnce([createSchemaRow()]).mockResolvedValue([]);
      const c = createMockContext({
        method: operation === 'delete' ? 'DELETE' : 'PATCH',
        params: { id: 'schema-1' },
        body: { new_field_key: 'emp_id' },
      }) as Parameters<typeof adminCustomClaimDeleteHandler>[0];
      vi.mocked(resolveTenantAssignedDatabaseSourcesFromRegistry).mockResolvedValueOnce([
        { source: c.env.DB },
        { source: c.env.DB },
      ] as Awaited<ReturnType<typeof resolveTenantAssignedDatabaseSourcesFromRegistry>>);
      const mutation =
        operation === 'delete' ? mockDeleteStoredCustomClaimData : mockRenameStoredCustomClaimData;
      mutation.mockRejectedValueOnce(failure).mockImplementationOnce(async () => {
        delayedStarted();
        await delayedWrite;
        delayedCommitted();
        return { affectedUsers: 1, processedUsers: 1, failedUsers: 0 };
      });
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
        const response = await (operation === 'delete'
          ? adminCustomClaimDeleteHandler(c)
          : adminCustomClaimRenameHandler(c));
        handlerFinished();
        return response;
      }).then(
        (response) => response,
        (error: unknown) => error
      );
      try {
        await vi.waitFor(() => expect(delayedStarted).toHaveBeenCalledOnce());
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
      expect(
        (mockDbExecute.mock.calls as unknown[][]).some(([sql]) =>
          String(sql).startsWith('DELETE FROM custom_claim_schemas')
        )
      ).toBe(false);
    }
  );

  // ===========================================================================
  // LIST
  // ===========================================================================

  describe('GET /api/admin/custom-claims (List)', () => {
    it('should return paginated list of schemas', async () => {
      const schemas = [createSchemaRow(), createSchemaRow({ id: 'schema-2', field_key: 'dept' })];
      mockDbQuery
        .mockResolvedValueOnce([{ count: 2 }]) // COUNT query
        .mockResolvedValueOnce(schemas); // SELECT query

      const c = createMockContext({});
      const res = await adminCustomClaimsListHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.schemas).toHaveLength(2);
      expect(body.pagination.total).toBe(2);
      expect(body.pagination.page).toBe(1);
    });

    it('should apply search filter', async () => {
      mockDbQuery.mockResolvedValueOnce([{ count: 0 }]).mockResolvedValueOnce([]);

      const c = createMockContext({ query: { search: 'emp' } });
      await adminCustomClaimsListHandler(c);

      // Verify search LIKE pattern was passed
      const countCall = mockDbQuery.mock.calls[0];
      expect(countCall[0]).toContain('LIKE');
      expect(countCall[1]).toContain('%emp%');
    });

    it('should apply field_type filter', async () => {
      mockDbQuery.mockResolvedValueOnce([{ count: 0 }]).mockResolvedValueOnce([]);

      const c = createMockContext({ query: { field_type: 'number' } });
      await adminCustomClaimsListHandler(c);

      const countCall = mockDbQuery.mock.calls[0];
      expect(countCall[0]).toContain('field_type = ?');
      expect(countCall[1]).toContain('number');
    });

    it('should limit page size to 100', async () => {
      mockDbQuery.mockResolvedValueOnce([{ count: 1 }]).mockResolvedValueOnce([]);

      const c = createMockContext({ query: { limit: '500' } });
      const res = await adminCustomClaimsListHandler(c);
      const { body } = await getResponseData(res);

      expect(body.pagination.limit).toBe(100);
    });
  });

  describe('GET /api/admin/custom-claims/presets', () => {
    it('should return presets and existing field keys', async () => {
      mockDbQuery.mockResolvedValueOnce([{ field_key: 'email' }]);

      const c = createMockContext({});
      const res = await adminCustomClaimPresetsListHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.presets[0].id).toBe('oidc_standard');
      expect(body.presets[0]).toEqual(expect.objectContaining({ label: expect.any(String) }));
      expect(body.presets[0]).not.toHaveProperty('name');
      expect(body.presets[0].fields).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            field_key: 'gender',
            display_label: 'Gender',
            field_type: 'string',
          }),
        ])
      );
      expect(body.presets).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ id: 'scim_core_user' }),
          expect.objectContaining({ id: 'scim_enterprise_user' }),
          expect.objectContaining({ id: 'saml_eduperson' }),
          expect.objectContaining({ id: 'authorization_context' }),
        ])
      );
      expect(
        body.presets
          .find((preset: { id: string }) => preset.id === 'authorization_context')
          ?.fields.find((field: { field_key: string }) => field.field_key === 'roles')
      ).toMatchObject({ cardinality: 'multi' });
      expect(body.existing_field_keys).toEqual(['email']);
    });
  });

  describe('POST /api/admin/custom-claims/presets/apply', () => {
    it('should create missing selected preset fields and skip existing fields', async () => {
      mockDbQuery
        .mockResolvedValueOnce([{ field_key: 'email' }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ id: 'existing-email' }]);
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'POST',
        body: {
          preset_id: 'oidc_standard',
          field_keys: ['name', 'email'],
        },
      });

      const res = await adminCustomClaimPresetApplyHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.created_count).toBe(1);
      expect(body.created_field_keys).toEqual(['name']);
      expect(body.skipped_field_keys).toEqual(['email']);
      expect(mockDbExecute.mock.calls[0][0]).toContain('INSERT INTO custom_claim_schemas');
      expect(mockDbExecute.mock.calls[0][0]).toContain('ui_group_key');
      expect(mockDbExecute.mock.calls[0][0]).toContain("0, 0, 0, 'any'");
    });

    it('should reject unknown preset field keys', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          preset_id: 'oidc_standard',
          field_keys: ['unknown_claim'],
        },
      });

      const res = await adminCustomClaimPresetApplyHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });
  });

  // ===========================================================================
  // CREATE
  // ===========================================================================

  describe('POST /api/admin/custom-claims (Create)', () => {
    it('should create a schema with valid input', async () => {
      mockDbQuery
        .mockResolvedValueOnce([]) // duplicate check
        .mockResolvedValueOnce([createSchemaRow({ id: 'test-id-123' })]); // fetch created
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'employee_id',
          display_label: 'Employee ID',
          field_type: 'string',
          is_pii: false,
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(201);
      expect(body.schema).toBeDefined();
    });

    it('should reject missing field_key', async () => {
      const c = createMockContext({
        method: 'POST',
        body: { display_label: 'Test' },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should reject invalid field_key pattern', async () => {
      const c = createMockContext({
        method: 'POST',
        body: { field_key: 'Invalid-Key', display_label: 'Test' },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should reject reserved OIDC claim names', async () => {
      const c = createMockContext({
        method: 'POST',
        body: { field_key: 'sub', display_label: 'Subject' },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it.each(['ial', 'ial_verified_at', 'eduperson_assurance', 'verified_claims'])(
      'should reject creation of %s, a CSV import column that carries identity assurance',
      async (fieldKey) => {
        const c = createMockContext({
          method: 'POST',
          body: { field_key: fieldKey, display_label: 'Assurance look-alike' },
        });

        const res = await adminCustomClaimCreateHandler(c);
        const { body, status } = await getResponseData(res);

        expect(status).toBe(400);
        expect(body.error_code).toBe('AR130002');
        expect(mockDbExecute).not.toHaveBeenCalled();
      }
    );

    it.each(['display_name', 'picture_url'])(
      'should reject creation of built-in profile field %s',
      async (fieldKey) => {
        const c = createMockContext({
          method: 'POST',
          body: { field_key: fieldKey, display_label: 'Duplicate built-in' },
        });

        const res = await adminCustomClaimCreateHandler(c);
        const { body, status } = await getResponseData(res);

        expect(status).toBe(400);
        expect(body.error_code).toBe('AR130002');
      }
    );

    it('should reject display_label longer than 255 chars', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'A'.repeat(256),
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should reject description longer than 2000 chars', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          description: 'X'.repeat(2001),
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should reject invalid field_type', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          field_type: 'invalid',
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should reject duplicate active field_key', async () => {
      mockDbQuery.mockResolvedValueOnce([{ id: 'existing' }]); // duplicate found

      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'employee_id',
          display_label: 'Employee ID',
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should reject validation_rules larger than 4KB', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          field_type: 'number',
          validation_rules: Object.fromEntries(
            Array.from({ length: 300 }, (_, i) => [`k${i}_${'x'.repeat(10)}`, i])
          ),
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should reject examples_json larger than the storage budget on create', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          field_type: 'string',
          examples_json: { values: Array.from({ length: 101 }, (_, index) => `value_${index}`) },
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
      expect(mockDbExecute).not.toHaveBeenCalled();
    });

    it('should reject deeply nested examples_json on create', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          field_type: 'string',
          examples_json: {
            a: { b: { c: { d: { e: { f: { g: { h: { i: 'too deep' } } } } } } } },
          },
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(mockDbExecute).not.toHaveBeenCalled();
    });

    it('should reject required_scopes with more than 50 items', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          required_scopes: Array.from({ length: 51 }, (_, i) => `scope_${i}`),
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should reject enum_values with more than 100 items', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          field_type: 'enum',
          validation_rules: { enum_values: Array.from({ length: 101 }, (_, i) => `v${i}`) },
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should reject unsafe regex patterns (ReDoS)', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          field_type: 'string',
          validation_rules: { pattern: '(a+)+$' },
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should accept safe regex patterns', async () => {
      mockDbQuery
        .mockResolvedValueOnce([]) // no duplicate
        .mockResolvedValueOnce([createSchemaRow({ id: 'test-id-123' })]); // fetch created
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          field_type: 'string',
          validation_rules: { pattern: '^[a-z0-9]+$', min_length: 1, max_length: 100 },
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(201);
    });

    it('should reject claim_namespace without http/https scheme', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          claim_namespace: 'ftp://example.com/',
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should accept valid claim_namespace and normalize trailing slash', async () => {
      mockDbQuery
        .mockResolvedValueOnce([]) // no duplicate
        .mockResolvedValueOnce([
          createSchemaRow({
            id: 'test-id-123',
            claim_namespace: 'https://example.com/claims/',
          }),
        ]);
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          claim_namespace: 'https://example.com/claims',
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(201);
      // Verify normalized namespace was passed to INSERT
      const insertCall = mockDbExecute.mock.calls[0];
      expect(insertCall[1]).toContain('https://example.com/claims/');
    });

    it('should reject invalid scope_mode', async () => {
      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'test_field',
          display_label: 'Test',
          scope_mode: 'invalid',
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should preserve registration_required when signup visibility is disabled on create', async () => {
      mockDbQuery
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([createSchemaRow({ id: 'test-id-123' })]);
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'POST',
        body: {
          field_key: 'employee_id',
          display_label: 'Employee ID',
          field_type: 'string',
          is_pii: false,
          show_on_registration: false,
          registration_required: true,
        },
      });

      const res = await adminCustomClaimCreateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(201);
      const insertSql = mockDbExecute.mock.calls[0][0] as string;
      const insertParams = mockDbExecute.mock.calls[0][1] as unknown[];
      const columns = insertSql
        .slice(insertSql.indexOf('(') + 1, insertSql.indexOf(')'))
        .split(',')
        .map((column) => column.trim());
      expect(insertParams[columns.indexOf('show_on_registration')]).toBe(0);
      expect(insertParams[columns.indexOf('registration_required')]).toBe(1);
      expect(insertParams[columns.indexOf('registration_order')]).toBe(0);
      expect(insertParams[columns.indexOf('registration_placeholder')]).toBeNull();
    });
  });

  // ===========================================================================
  // RESERVED NAMES
  // ===========================================================================

  describe('GET /api/admin/custom-claims/reserved-names', () => {
    it('should return sorted list of reserved names', async () => {
      const c = createMockContext({});
      const res = await adminCustomClaimsReservedNamesHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.reserved_names).toBeInstanceOf(Array);
      expect(body.reserved_names).toEqual(
        // `account_id`: the account's ID, which the persistent_identifier step is given by the
        // runtime, never read from a custom field.
        expect.arrayContaining([
          'sub',
          'account_id',
          'email',
          'display_name',
          'picture_url',
          'ial',
          'ial_verified_at',
        ])
      );
      // Verify sorted
      const sorted = [...body.reserved_names].sort();
      expect(body.reserved_names).toEqual(sorted);
    });
  });

  // ===========================================================================
  // STATS
  // ===========================================================================

  describe('GET /api/admin/custom-claims/stats', () => {
    it('should return stats from DB and cache result', async () => {
      mockDbQuery
        .mockResolvedValueOnce([{ count: 5 }]) // total
        .mockResolvedValueOnce([{ count: 3 }]) // non-pii
        .mockResolvedValueOnce([{ count: 2 }]) // pii
        .mockResolvedValueOnce([{ count: 10 }]) // non-pii users
        .mockResolvedValueOnce([]) // field usage
        .mockResolvedValueOnce([{ count: 0 }]); // error count
      mockPiiQuery.mockResolvedValueOnce([{ count: 7 }]); // pii users

      const mockKV = createMockKV();
      const c = createMockContext({ kv: mockKV });
      const res = await adminCustomClaimsStatsHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.total).toBe(5);
      expect(body.active_non_pii).toBe(3);
      expect(body.active_pii).toBe(2);
      expect(body.pii_users_approximate).toBe(true);
      // Verify KV cache was written
      expect(mockKV.put).toHaveBeenCalled();
    });

    it('should return cached stats when available', async () => {
      const cachedStats = { total: 10, active_non_pii: 5 };
      const mockKV = createMockKV();
      mockKV._store.set('custom_claim_stats:test-tenant', JSON.stringify(cachedStats));

      const c = createMockContext({ kv: mockKV });
      const res = await adminCustomClaimsStatsHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.total).toBe(10);
      // DB should not have been queried
      expect(mockDbQuery).not.toHaveBeenCalled();
    });

    it('should handle corrupted cache and regenerate', async () => {
      const mockKV = createMockKV();
      mockKV._store.set('custom_claim_stats:test-tenant', 'invalid-json{{{');

      mockDbQuery
        .mockResolvedValueOnce([{ count: 1 }])
        .mockResolvedValueOnce([{ count: 1 }])
        .mockResolvedValueOnce([{ count: 0 }])
        .mockResolvedValueOnce([{ count: 0 }])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ count: 0 }]);
      mockPiiQuery.mockResolvedValueOnce([{ count: 0 }]);

      const c = createMockContext({ kv: mockKV });
      const res = await adminCustomClaimsStatsHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.total).toBe(1);
      // Cache was deleted then re-written
      expect(mockKV.delete).toHaveBeenCalled();
    });
  });

  describe('POST /api/admin/custom-claims/required-violations/detect', () => {
    it('should rescan active users and return violating previews', async () => {
      mockDbQuery.mockResolvedValueOnce([{ id: 'user-1' }, { id: 'user-2' }]);
      const statuses = [
        {
          userId: 'user-1',
          lifecycleState: 'incomplete',
          missingRequiredFields: [
            {
              fieldKey: 'department',
              label: 'Department',
              fieldType: 'string',
            },
          ],
        },
        {
          userId: 'user-2',
          lifecycleState: 'active',
          missingRequiredFields: [],
        },
      ];
      mockGetRequiredCustomClaimViolationStatuses.mockImplementation(
        async ({ userIds }: { userIds: string[] }) => ({
          requiredSchemaCount: 1,
          users: statuses.filter((status) => userIds.includes(status.userId)),
        })
      );
      mockPiiQuery.mockResolvedValueOnce([
        { id: 'user-1', email: 'missing@example.com', name: 'Missing User' },
      ]);

      const c = createMockContext({
        method: 'POST',
        query: { limit: '5' },
      });
      const res = await adminCustomClaimRequiredViolationsDetectHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.summary.scanned_users).toBe(2);
      expect(body.summary.violating_users).toBe(1);
      expect(body.summary.required_schema_count).toBe(1);
      expect(body.violations).toEqual([
        {
          user_id: 'user-1',
          email: 'missing@example.com',
          name: 'Missing User',
          lifecycle_state: 'incomplete',
          missing_required_fields: [
            {
              field_key: 'department',
              label: 'Department',
              field_type: 'string',
            },
          ],
        },
      ]);
      expect(mockGetRequiredCustomClaimViolationStatuses).toHaveBeenCalledTimes(2);
      expect(
        mockGetRequiredCustomClaimViolationStatuses.mock.calls.map(
          ([input]) => (input as { userIds: string[] }).userIds[0]
        )
      ).toEqual(['user-1', 'user-2']);
    });

    it('should return empty results when there are no active users to scan', async () => {
      mockDbQuery.mockResolvedValueOnce([]);

      const c = createMockContext({
        method: 'POST',
      });
      const res = await adminCustomClaimRequiredViolationsDetectHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.summary.scanned_users).toBe(0);
      expect(body.summary.violating_users).toBe(0);
      expect(body.violations).toEqual([]);
      expect(mockPiiQuery).not.toHaveBeenCalled();
    });
  });

  // ===========================================================================
  // GET SINGLE
  // ===========================================================================

  describe('GET /api/admin/custom-claims/:id', () => {
    it('should return schema with user count', async () => {
      mockDbQuery
        .mockResolvedValueOnce([createSchemaRow()]) // schema
        .mockResolvedValueOnce([{ count: 5 }]); // user count

      const c = createMockContext({ params: { id: 'schema-1' } });
      const res = await adminCustomClaimGetHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.schema.field_key).toBe('employee_id');
      expect(body.user_count).toBe(5);
      expect(body.user_count_approximate).toBe(false);
    });

    it('should return 404 for non-existent schema', async () => {
      mockDbQuery.mockResolvedValueOnce([]);

      const c = createMockContext({ params: { id: 'nonexistent' } });
      const res = await adminCustomClaimGetHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(404);
    });

    it('should return approximate count for PII schema', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow({ is_pii: 1 })]);
      mockPiiQuery.mockResolvedValueOnce([{ count: 42 }]);

      const c = createMockContext({ params: { id: 'schema-1' } });
      const res = await adminCustomClaimGetHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.user_count).toBe(42);
      expect(body.user_count_approximate).toBe(true);
    });
  });

  // ===========================================================================
  // UPDATE
  // ===========================================================================

  describe('enum choices and their labels', () => {
    const enumRow = (overrides: Record<string, unknown> = {}) =>
      createSchemaRow({
        field_key: 'gender',
        field_type: 'enum',
        validation_rules: JSON.stringify({
          enum_values: ['female', 'male', 'other'],
        }),
        ...overrides,
      });

    /** Answers by statement: the schema row, and the users holding values. */
    function respond(row: Record<string, unknown>, held: { field_value: string; count: number }[]) {
      const fieldKey = typeof row.field_key === 'string' ? row.field_key : 'gender';
      const expanded = held.flatMap(({ field_value, count }, groupIdx) =>
        Array.from({ length: count }, (_, idx) => ({
          user_id: `u-${String(groupIdx).padStart(2, '0')}-${String(idx).padStart(6, '0')}`,
          custom_fields_json: JSON.stringify({ [fieldKey]: field_value }),
        }))
      );
      mockDbQuery.mockImplementation(async (sql: string, params?: unknown[]) => {
        if (sql.includes('SELECT user_id, custom_fields_json')) {
          const afterUser =
            typeof (params ?? [])[1] === 'string' ? ((params ?? [])[1] as string) : '';
          return expanded.filter((item) => item.user_id > afterUser).slice(0, 500);
        }
        if (sql.includes('custom_claim_schemas')) return [row];
        return [];
      });
    }

    /** The validation rules the handler wrote, as stored. */
    const storedRules = (): Record<string, unknown> | undefined => {
      const calls = mockDbExecute.mock.calls as unknown as [string, unknown[] | undefined][];
      const call = calls.find(([sql]) => sql.includes('custom_claim_schemas'));
      const json = call?.[1]?.find(
        (value): value is string => typeof value === 'string' && value.includes('enum_values')
      );
      return json ? (JSON.parse(json) as Record<string, unknown>) : undefined;
    };

    type HandlerContext = Parameters<typeof adminCustomClaimUpdateHandler>[0];
    /** The mock context, typed as the handlers take it. */
    const context = (options: Parameters<typeof createMockContext>[0]): HandlerContext =>
      createMockContext(options) as HandlerContext;

    /** The answer of a handler, typed. */
    const read = async (
      response: Response | void
    ): Promise<{ status: number; body: Record<string, unknown> }> => {
      if (!response) throw new Error('No response');
      return {
        status: response.status,
        body: await response.json<Record<string, unknown>>(),
      };
    };

    it('stores the values of enum_options as enum_values, labels trimmed', async () => {
      // No attribute has the key yet.
      mockDbQuery.mockResolvedValue([]);
      const c = context({
        method: 'POST',
        body: {
          field_key: 'country',
          display_label: 'Country',
          field_type: 'enum',
          validation_rules: {
            enum_options: [
              { value: ' jp ', label: ' Japan ', labels: { ja: '日本', fr: ' ' } },
              { value: 'us', labels: { ja: 'アメリカ合衆国' } },
            ],
          },
        },
      });
      const { body, status } = await read(await adminCustomClaimCreateHandler(c));
      expect(status, JSON.stringify(body)).toBe(201);
      expect(storedRules()).toEqual({
        enum_values: ['jp', 'us'],
        enum_options: [
          { value: 'jp', label: 'Japan', labels: { ja: '日本' } },
          { value: 'us', labels: { ja: 'アメリカ合衆国' } },
        ],
      });
    });

    it.each([
      ['a value listed twice', { enum_options: [{ value: 'a' }, { value: ' a' }] }],
      ['an unknown language', { enum_options: [{ value: 'a', labels: { xx: 'A' } }] }],
      ['an empty value', { enum_values: ['a', ' '] }],
      [
        'enum_values that disagree with the options',
        { enum_values: ['b'], enum_options: [{ value: 'a' }] },
      ],
    ])('refuses %s', async (_name, rules) => {
      const c = context({
        method: 'POST',
        body: {
          field_key: 'country',
          display_label: 'Country',
          field_type: 'enum',
          validation_rules: rules,
        },
      });
      const { status } = await read(await adminCustomClaimCreateHandler(c));
      expect(status).toBe(400);
    });

    it('refuses to remove a choice users hold, with how many hold it', async () => {
      respond(enumRow(), [
        { field_value: 'female', count: 3 },
        { field_value: 'other', count: 1200 },
      ]);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { validation_rules: { enum_values: ['female', 'male'] } },
      });
      const { body, status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(409);
      expect(body).toMatchObject({
        error: 'enum_value_in_use',
        reason: 'held',
        values: [{ value: 'other', users: 1200 }],
      });
      expect(storedRules()).toBeUndefined();
    });

    it('removes a choice nobody holds, and adds labels to the others', async () => {
      respond(enumRow(), []);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: {
          validation_rules: {
            enum_options: [
              { value: 'female', labels: { ja: '女性' } },
              { value: 'male', labels: { ja: '男性' } },
            ],
          },
        },
      });
      const { status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(200);
      expect(storedRules()?.enum_values).toEqual(['female', 'male']);
    });

    it('refuses to remove a choice of an encrypted attribute while anyone holds it', async () => {
      respond(enumRow({ is_pii: 1 }), []);
      mockCountUsersWithPiiFieldData.mockResolvedValueOnce(2);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { validation_rules: { enum_values: ['female', 'male'] } },
      });
      const { body, status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(409);
      expect(body).toMatchObject({ error: 'enum_value_in_use', reason: 'encrypted', holders: 2 });
    });

    it('reads stored rules that come back as an object (PostgreSQL jsonb)', async () => {
      respond(enumRow({ validation_rules: { enum_values: ['female', 'male', 'other'] } }), [
        { field_value: 'other', count: 5 },
      ]);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { validation_rules: { enum_values: ['female', 'male'] } },
      });
      const { status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(409);
    });

    it('refuses to constrain an enum that allowed any value when users hold others', async () => {
      respond(enumRow({ validation_rules: null }), [{ field_value: 'b', count: 4 }]);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { validation_rules: { enum_values: ['a'] } },
      });
      const { body, status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(409);
      expect(body.values).toEqual([{ value: 'b', users: 4 }]);
    });

    it('refuses to make an attribute an enum that leaves out held values', async () => {
      respond(createSchemaRow({ field_key: 'plan', field_type: 'string' }), [
        { field_value: 'gold', count: 2 },
      ]);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { field_type: 'enum', validation_rules: { enum_values: ['silver'] } },
      });
      const { status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(409);
    });

    it('refuses narrower choices when the users are too many to check', async () => {
      // Every page is full of allowed values: the scan stops at its budget before the end.
      const page = Array.from({ length: 500 }, (_, idx) => ({
        user_id: `u-${String(idx).padStart(6, '0')}`,
        custom_fields_json: JSON.stringify({ gender: 'female' }),
      }));
      mockDbQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('SELECT user_id, custom_fields_json')) return page;
        if (sql.includes('custom_claim_schemas')) return [enumRow()];
        return [];
      });
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { validation_rules: { enum_values: ['female', 'male'] } },
      });
      const { body, status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(409);
      expect(body).toMatchObject({ error: 'enum_value_in_use', reason: 'unverifiable' });
    });

    it('lets choices be added without reading who holds what', async () => {
      respond(enumRow(), [{ field_value: 'other', count: 9 }]);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { validation_rules: { enum_values: ['female', 'male', 'other', 'unspecified'] } },
      });
      const { status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(200);
    });

    it('limits the stored rules by their UTF-8 bytes, not their characters', async () => {
      respond(enumRow(), []);
      // About 41,000 characters (under 64K) but about 121,000 bytes (over 64KB).
      const labels = Object.fromEntries(
        ['ja', 'ko', 'zh-CN', 'zh-TW'].map((locale) => [locale, 'あ'.repeat(100)])
      );
      const rules = {
        enum_options: Array.from({ length: 100 }, (_, index) => ({ value: `v${index}`, labels })),
      };
      expect(JSON.stringify(rules).length).toBeLessThan(64 * 1024);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { validation_rules: rules },
      });
      const { status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(400);
    });

    it('limits the rules as stored, with the enum_values normalizing adds', async () => {
      respond(enumRow(), []);
      // Under 64KB as sent; the enum_values added on normalizing take it over.
      const rules = {
        enum_options: Array.from({ length: 100 }, (_, index) => ({
          value: `${String(index).padStart(3, '0')}${'v'.repeat(125)}`,
          label: 'l'.repeat(100),
          labels: { en: 'e'.repeat(100), fr: 'f'.repeat(100), de: 'd'.repeat(100) },
        })),
      };
      const sent = JSON.stringify(rules).length;
      expect(sent).toBeLessThan(64 * 1024);
      expect(sent + 100 * 131).toBeGreaterThan(64 * 1024);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { validation_rules: rules },
      });
      const { status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(400);
    });

    it('reads a PostgreSQL count of 0 (text) as no holder of an encrypted attribute', async () => {
      respond(enumRow({ is_pii: 1 }), []);
      mockCountUsersWithPiiFieldData.mockResolvedValueOnce('0');
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { validation_rules: { enum_values: ['female', 'male'] } },
      });
      const { status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(200);
    });

    it('checks the stored rules against a new field type', async () => {
      respond(enumRow(), []);
      const c = context({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { field_type: 'string' },
      });
      const { status } = await read(await adminCustomClaimUpdateHandler(c));
      expect(status).toBe(400);
    });
  });

  describe('PUT /api/admin/custom-claims/:id (Update)', () => {
    it('should update schema fields', async () => {
      mockDbQuery
        .mockResolvedValueOnce([createSchemaRow()]) // fetch existing
        .mockResolvedValueOnce([createSchemaRow({ display_label: 'Updated Label' })]); // fetch updated
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { display_label: 'Updated Label' },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.schema).toBeDefined();
    });

    it.each(['ial', 'ial_verified_at'])(
      'should reject making a deactivated %s attribute active again',
      async (fieldKey) => {
        mockDbQuery.mockResolvedValueOnce([createSchemaRow({ field_key: fieldKey, is_active: 0 })]);

        const c = createMockContext({
          method: 'PUT',
          params: { id: 'schema-1' },
          body: { is_active: true },
        });

        const res = await adminCustomClaimUpdateHandler(c);
        const { body, status } = await getResponseData(res);

        expect(status).toBe(400);
        expect(body.error_code).toBe('AR130002');
        expect(mockDbExecute).not.toHaveBeenCalled();
      }
    );

    it('should reject display label changes for built-in profile schemas', async () => {
      mockDbQuery.mockResolvedValueOnce([
        createSchemaRow({
          id: 'builtin:test-tenant:display_name',
          field_key: 'display_name',
          display_label: 'Display Name',
          is_system: true,
        }),
      ]);

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'builtin:test-tenant:display_name' },
        body: { display_label: 'Renamed Profile Field' },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(403);
      expect(body.error).toBe('forbidden');
      expect(mockDbExecute).not.toHaveBeenCalled();
    });

    it('should reject is_pii change', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow({ is_pii: 0 })]);

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { is_pii: true },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should reject field_key change (must use rename)', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow()]);

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { field_key: 'new_key' },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should block updates during non-active operation', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow({ operation_status: 'renaming' })]);

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { display_label: 'Test' },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should reject empty update body', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow()]);

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: {},
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should reject a cardinality change when non-PII values exist', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow()]).mockResolvedValueOnce([{ count: 3 }]);

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { cardinality: 'multi' },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(409);
      expect(body.error_code).toBe('AR060005');
      expect(mockDbExecute).toHaveBeenCalledTimes(2);
      expect(mockDbExecute.mock.calls[0][0]).toContain("operation_status = 'reconfiguring'");
      expect(mockDbExecute.mock.calls[1][1]).toEqual(
        expect.arrayContaining(['active', null, 'schema-1', 'test-tenant', 'reconfiguring'])
      );
    });

    it('should reject a cardinality change when PII values exist', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow({ is_pii: 1 })]);
      mockPiiQuery.mockResolvedValueOnce([{ count: 2 }]);

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { cardinality: 'multi' },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(409);
      expect(mockPiiQuery).toHaveBeenCalledWith('COUNT_PII_FIELD_USERS', 'employee_id');
      expect(mockDbExecute).toHaveBeenCalledTimes(2);
    });

    it('fences writes while changing cardinality and restores the active state on success', async () => {
      mockDbQuery
        .mockResolvedValueOnce([createSchemaRow()])
        .mockResolvedValueOnce([{ count: 0 }])
        .mockResolvedValueOnce([createSchemaRow({ cardinality: 'multi' })]);

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: { cardinality: 'multi' },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(mockDbExecute).toHaveBeenCalledTimes(2);
      expect(mockDbExecute.mock.calls[0][0]).toContain("operation_status = 'reconfiguring'");
      expect(mockDbExecute.mock.calls[1][1]).toEqual(
        expect.arrayContaining(['multi', 'active', null, 'reconfiguring'])
      );
    });

    it('should reject examples_json larger than the storage budget on update', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow()]);

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: {
          examples_json: { values: Array.from({ length: 101 }, (_, index) => `value_${index}`) },
        },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
      expect(mockDbExecute).not.toHaveBeenCalled();
    });

    it('should preserve registration_required when signup visibility is disabled on update', async () => {
      mockDbQuery
        .mockResolvedValueOnce([
          createSchemaRow({ show_on_registration: 1, registration_required: 1 }),
        ])
        .mockResolvedValueOnce([
          createSchemaRow({ show_on_registration: 0, registration_required: 0 }),
        ]);
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'PUT',
        params: { id: 'schema-1' },
        body: {
          show_on_registration: false,
          registration_required: true,
        },
      });

      const res = await adminCustomClaimUpdateHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(mockDbExecute.mock.calls[0][0]).toContain('registration_required = ?');
      expect(mockDbExecute.mock.calls[0][1]).toContain(1);
    });
  });

  // ===========================================================================
  // DELETE (2-phase)
  // ===========================================================================

  describe('DELETE /api/admin/custom-claims/:id (2-phase)', () => {
    it('should reject deletion of PostgreSQL boolean system schemas', async () => {
      mockDbQuery.mockResolvedValueOnce([
        createSchemaRow({ id: 'builtin:test-tenant:email', field_key: 'email', is_system: true }),
      ]);

      const c = createMockContext({
        method: 'DELETE',
        params: { id: 'builtin:test-tenant:email' },
      });

      const res = await adminCustomClaimDeleteHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(403);
      expect(body.error).toBe('forbidden');
      expect(mockDbExecute).not.toHaveBeenCalled();
    });

    it('should delete non-PII schema with cascade', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow()]);
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'DELETE',
        params: { id: 'schema-1' },
      });

      const res = await adminCustomClaimDeleteHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.deleted_id).toBe('schema-1');
      // Phase 1: mark as deleting (CAS)
      expect(mockDbExecute.mock.calls[0][0]).toContain('UPDATE custom_claim_schemas SET');
      expect(mockDbExecute.mock.calls[0][1]).toEqual([
        'deleting',
        expect.any(Number),
        'schema-1',
        'test-tenant',
        'active',
        'error',
      ]);
      // Phase 2: delete user data
      expect(mockDbExecute.mock.calls[1][0]).toContain('DELETE FROM user_custom_fields');
      // Phase 3: delete schema
      expect(mockDbExecute.mock.calls[2][0]).toContain('DELETE FROM custom_claim_schemas');
    });

    it('should use CAS pattern and fail on concurrent modification', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow()]);
      mockDbExecute.mockResolvedValueOnce({ rowsAffected: 0 }); // CAS failure

      const c = createMockContext({
        method: 'DELETE',
        params: { id: 'schema-1' },
      });

      const res = await adminCustomClaimDeleteHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should handle PII delete with partial failure → error state', async () => {
      const mockKV = createMockKV();
      mockDbQuery.mockResolvedValueOnce([createSchemaRow({ is_pii: 1 })]);
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 }); // CAS success

      // PII batch: 2 users, one fails
      mockPiiQuery.mockResolvedValueOnce([
        { id: 'user-1', custom_attributes_json: '{"employee_id":"val1"}' },
        { id: 'user-2', custom_attributes_json: '{bad-json' },
      ]);
      mockPiiExecute.mockResolvedValueOnce({ rowsAffected: 1 }); // user-1 success
      // user-2 will fail on JSON.parse

      const c = createMockContext({
        method: 'DELETE',
        params: { id: 'schema-1' },
        kv: mockKV,
      });

      const res = await adminCustomClaimDeleteHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(500);
      expect(body.success).toBe(false);
      // Should have set error state
      const errorUpdateCall = mockDbExecute.mock.calls.find(
        (call: unknown[]) => Array.isArray(call[1]) && call[1][0] === 'error'
      );
      expect(errorUpdateCall).toBeDefined();
      expect(mockKV.delete).toHaveBeenCalledWith('custom_claim_schemas:test-tenant');
    });

    it('should block delete during renaming operation', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow({ operation_status: 'renaming' })]);

      const c = createMockContext({
        method: 'DELETE',
        params: { id: 'schema-1' },
      });

      const res = await adminCustomClaimDeleteHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });
  });

  // ===========================================================================
  // RENAME (2-phase)
  // ===========================================================================

  describe('PATCH /api/admin/custom-claims/:id/rename (2-phase)', () => {
    it('should reject renaming PostgreSQL boolean system schemas', async () => {
      mockDbQuery.mockResolvedValueOnce([
        createSchemaRow({
          id: 'builtin:test-tenant:display_name',
          field_key: 'display_name',
          is_system: true,
        }),
      ]);

      const c = createMockContext({
        method: 'PATCH',
        params: { id: 'builtin:test-tenant:display_name' },
        body: { new_field_key: 'renamed_display_name' },
      });

      const res = await adminCustomClaimRenameHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(403);
      expect(body.error).toBe('forbidden');
      expect(mockDbExecute).not.toHaveBeenCalled();
    });

    it('should rename non-PII field_key', async () => {
      mockDbQuery
        .mockResolvedValueOnce([createSchemaRow()]) // fetch existing
        .mockResolvedValueOnce([]) // no conflict
        .mockResolvedValueOnce([createSchemaRow({ field_key: 'emp_id' })]) // normalize active_field_key
        .mockResolvedValueOnce([createSchemaRow({ field_key: 'emp_id' })]); // fetch updated
      mockDbExecute
        .mockResolvedValue({ rowsAffected: 1 })
        .mockResolvedValueOnce({ rowsAffected: 1 }) // CAS: mark renaming
        .mockResolvedValueOnce({ rowsAffected: 5 }); // update user_custom_fields

      const c = createMockContext({
        method: 'PATCH',
        params: { id: 'schema-1' },
        body: { new_field_key: 'emp_id' },
      });

      const res = await adminCustomClaimRenameHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.old_key).toBe('employee_id');
      expect(body.new_key).toBe('emp_id');
      expect(body.affected_users).toBe(5);
    });

    it.each(['ial', 'ial_verified_at'])(
      'should reject renaming to %s, a CSV import column that carries identity assurance',
      async (newKey) => {
        const c = createMockContext({
          method: 'PATCH',
          params: { id: 'schema-1' },
          body: { new_field_key: newKey },
        });

        const res = await adminCustomClaimRenameHandler(c);
        const { body, status } = await getResponseData(res);

        expect(status).toBe(400);
        expect(body.error_code).toBe('AR130002');
        expect(mockDbExecute).not.toHaveBeenCalled();
      }
    );

    it('should reject missing new_field_key', async () => {
      const c = createMockContext({
        method: 'PATCH',
        params: { id: 'schema-1' },
        body: {},
      });

      const res = await adminCustomClaimRenameHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(400);
    });

    it('should reject reserved claim name as new key', async () => {
      const c = createMockContext({
        method: 'PATCH',
        params: { id: 'schema-1' },
        body: { new_field_key: 'email' },
      });

      const res = await adminCustomClaimRenameHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should reject rename to same key', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow()]);

      const c = createMockContext({
        method: 'PATCH',
        params: { id: 'schema-1' },
        body: { new_field_key: 'employee_id' },
      });

      const res = await adminCustomClaimRenameHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should reject rename if conflicting active key exists', async () => {
      mockDbQuery
        .mockResolvedValueOnce([createSchemaRow()]) // fetch existing
        .mockResolvedValueOnce([{ id: 'other-schema' }]); // conflict

      const c = createMockContext({
        method: 'PATCH',
        params: { id: 'schema-1' },
        body: { new_field_key: 'dept_code' },
      });

      const res = await adminCustomClaimRenameHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should use CAS and fail on concurrent modification', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow()]).mockResolvedValueOnce([]); // no conflict
      mockDbExecute.mockResolvedValueOnce({ rowsAffected: 0 }); // CAS failure

      const c = createMockContext({
        method: 'PATCH',
        params: { id: 'schema-1' },
        body: { new_field_key: 'new_key' },
      });

      const res = await adminCustomClaimRenameHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should handle PII rename with partial failure → error state', async () => {
      const mockKV = createMockKV();
      mockDbQuery.mockResolvedValueOnce([createSchemaRow({ is_pii: 1 })]).mockResolvedValueOnce([]); // no conflict
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 }); // CAS success

      // PII batch: 2 users, one fails
      mockPiiQuery.mockResolvedValueOnce([
        { id: 'user-1', custom_attributes_json: '{"employee_id":"val1"}' },
        { id: 'user-2', custom_attributes_json: '{corrupt' },
      ]);
      mockPiiExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'PATCH',
        params: { id: 'schema-1' },
        body: { new_field_key: 'emp_id' },
        kv: mockKV,
      });

      const res = await adminCustomClaimRenameHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(500);
      expect(body.success).toBe(false);
      expect(mockKV.delete).toHaveBeenCalledWith('custom_claim_schemas:test-tenant');
    });
  });

  // ===========================================================================
  // RETRY
  // ===========================================================================

  describe('POST /api/admin/custom-claims/:id/retry', () => {
    it('should reset delete error to active state', async () => {
      const mockKV = createMockKV();
      mockDbQuery.mockResolvedValueOnce([
        createSchemaRow({
          operation_status: 'error',
          operation_detail: JSON.stringify({ operation: 'delete', field_key: 'test' }),
        }),
      ]);
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'POST',
        params: { id: 'schema-1' },
        kv: mockKV,
      });

      const res = await adminCustomClaimRetryHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.action).toBe('reset_to_active');
      expect(mockKV.delete).toHaveBeenCalledWith('custom_claim_schemas:test-tenant');
    });

    it('should retry rename operation', async () => {
      const mockKV = createMockKV();
      mockDbQuery.mockResolvedValueOnce([
        createSchemaRow({
          operation_status: 'error',
          operation_detail: JSON.stringify({
            operation: 'rename',
            old_key: 'old_field',
            new_key: 'new_field',
          }),
        }),
      ]);
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });
      // Non-PII: check remaining then update
      mockDbQuery
        .mockResolvedValueOnce([{ count: 3 }]) // remaining count
        .mockResolvedValueOnce([createSchemaRow({ field_key: 'new_field' })]) // normalize active_field_key
        .mockResolvedValueOnce([createSchemaRow({ field_key: 'new_field' })]); // fetch updated
      mockDbExecute
        .mockResolvedValueOnce({ rowsAffected: 1 }) // CAS: mark renaming
        .mockResolvedValueOnce({ rowsAffected: 3 }) // update user_custom_fields
        .mockResolvedValueOnce({ rowsAffected: 1 }); // atomic update

      const c = createMockContext({
        method: 'POST',
        params: { id: 'schema-1' },
        kv: mockKV,
      });

      const res = await adminCustomClaimRetryHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.success).toBe(true);
      expect(body.action).toBe('rename_completed');
      expect(mockSchemaHistoryRecordChange).toHaveBeenCalledTimes(1);
      expect(mockKV.delete).toHaveBeenCalledWith('custom_claim_schemas:test-tenant');
    });

    it('should reject retry on non-error schema', async () => {
      mockDbQuery.mockResolvedValueOnce([createSchemaRow({ operation_status: 'active' })]);

      const c = createMockContext({
        method: 'POST',
        params: { id: 'schema-1' },
      });

      const res = await adminCustomClaimRetryHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(400);
      expect(body.error_code).toBe('AR130002');
    });

    it('should handle unparseable operation_detail by resetting to active', async () => {
      const mockKV = createMockKV();
      mockDbQuery.mockResolvedValueOnce([
        createSchemaRow({
          operation_status: 'error',
          operation_detail: 'not-valid-json{{{',
        }),
      ]);
      mockDbExecute.mockResolvedValue({ rowsAffected: 1 });

      const c = createMockContext({
        method: 'POST',
        params: { id: 'schema-1' },
        kv: mockKV,
      });

      const res = await adminCustomClaimRetryHandler(c);
      const { body, status } = await getResponseData(res);

      expect(status).toBe(200);
      expect(body.action).toBe('reset_to_active');
      expect(mockKV.delete).toHaveBeenCalledWith('custom_claim_schemas:test-tenant');
    });

    it('should return 404 for non-existent schema', async () => {
      mockDbQuery.mockResolvedValueOnce([]);

      const c = createMockContext({
        method: 'POST',
        params: { id: 'nonexistent' },
      });

      const res = await adminCustomClaimRetryHandler(c);
      const { status } = await getResponseData(res);

      expect(status).toBe(404);
    });
  });
});
