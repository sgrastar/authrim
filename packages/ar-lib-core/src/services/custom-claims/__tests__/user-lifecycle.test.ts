import { describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import { syncUserLifecycleState } from '../user-lifecycle';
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

describe('user-lifecycle', () => {
  function accountAuthenticationEnv(
    operations: string[],
    lifecycles?: string[],
    accountState: { lifecycle: string | null; lifecycleVersionMs: number | null } = {
      lifecycle: 'active',
      lifecycleVersionMs: 1_000,
    }
  ) {
    return {
      SESSION_REVOCATION_STORE: {
        idFromName: vi.fn((name: string) => name),
        get: vi.fn(() => ({
          getAccountStateRpc: vi.fn(async () => ({
            revokedAfterMs: null,
            lastLoginAtMs: null,
            lifecycleOperationId: null,
            ...accountState,
          })),
          setAccountLifecycleRpc: vi.fn(async (...args: unknown[]) => {
            operations.push('do');
            lifecycles?.push(String(args[3]));
            return { lifecycle: 'active' };
          }),
        })),
      },
    } as never;
  }

  it('materializes incomplete when required custom claims are missing', async () => {
    const state = {
      schemas: [makeSchema()],
      userCustomFields: new Map<string, Record<string, string>>(),
      lifecycleStates: new Map<string, string | null>([['user-1', 'active']]),
    };

    const result = await syncUserLifecycleState({
      db: createMockCoreDb(state),
      tenantId: 'default',
      userId: 'user-1',
    });

    expect(result.lifecycleState).toBe('incomplete');
    expect(result.missingRequiredFields).toEqual([
      {
        fieldKey: 'department',
        label: 'Department',
        fieldType: 'string',
      },
    ]);
    expect(state.lifecycleStates.get('user-1')).toBe('incomplete');
  });

  it('materializes active when all required custom claims are present', async () => {
    const state = {
      schemas: [makeSchema()],
      userCustomFields: new Map<string, Record<string, string>>([
        ['user-1', { department: 'Engineering' }],
      ]),
      lifecycleStates: new Map<string, string | null>([['user-1', 'incomplete']]),
    };

    const result = await syncUserLifecycleState({
      db: createMockCoreDb(state),
      tenantId: 'default',
      userId: 'user-1',
    });

    expect(result.lifecycleState).toBe('active');
    expect(result.missingRequiredFields).toEqual([]);
    expect(state.lifecycleStates.get('user-1')).toBe('active');
  });

  it('never moves an account being deleted, or deleted, back to another state', async () => {
    for (const removed of ['deleting', 'deleted']) {
      const state = {
        schemas: [makeSchema()],
        userCustomFields: new Map<string, Record<string, string>>([
          ['user-1', { department: 'Engineering' }],
        ]),
        lifecycleStates: new Map<string, string | null>([['user-1', removed]]),
      };

      await expect(
        syncUserLifecycleState({
          db: createMockCoreDb(state),
          tenantId: 'default',
          userId: 'user-1',
        })
      ).rejects.toThrow('canonical_account_removed');
      expect(state.lifecycleStates.get('user-1')).toBe(removed);
    }
  });

  it('can read schemas and custom data separately from the lifecycle state backend', async () => {
    const schemaState = {
      schemas: [makeSchema()],
      userCustomFields: new Map<string, Record<string, string>>(),
      lifecycleStates: new Map<string, string | null>(),
    };
    const dataState = {
      schemas: [],
      userCustomFields: new Map<string, Record<string, string>>([
        ['user-1', { department: 'Engineering' }],
      ]),
      lifecycleStates: new Map<string, string | null>(),
    };
    const stateDb = {
      schemas: [],
      userCustomFields: new Map<string, Record<string, string>>(),
      lifecycleStates: new Map<string, string | null>([['user-1', 'incomplete']]),
    };

    const result = await syncUserLifecycleState({
      db: createMockCoreDb(dataState),
      schemaDb: createMockCoreDb(schemaState),
      stateDb: createMockCoreDb(stateDb),
      tenantId: 'default',
      userId: 'user-1',
    });

    expect(result.lifecycleState).toBe('active');
    expect(result.missingRequiredFields).toEqual([]);
    expect(stateDb.lifecycleStates.get('user-1')).toBe('active');
  });

  it('restricts the account DO before materializing an incomplete lifecycle in D1', async () => {
    const operations: string[] = [];
    const state = {
      schemas: [makeSchema()],
      userCustomFields: new Map<string, Record<string, string>>(),
      lifecycleStates: new Map<string, string | null>([['user-1', 'active']]),
    };

    await syncUserLifecycleState({
      db: createMockCoreDb(state, operations),
      tenantId: 'default',
      userId: 'user-1',
      accountAuthenticationEnv: accountAuthenticationEnv(operations),
    });

    expect(operations).toEqual(['do', 'd1']);
  });

  it('materializes an active lifecycle in D1 before enabling the account DO', async () => {
    const operations: string[] = [];
    const state = {
      schemas: [makeSchema()],
      userCustomFields: new Map<string, Record<string, string>>([
        ['user-1', { department: 'Engineering' }],
      ]),
      lifecycleStates: new Map<string, string | null>([['user-1', 'incomplete']]),
    };

    await syncUserLifecycleState({
      db: createMockCoreDb(state, operations),
      tenantId: 'default',
      userId: 'user-1',
      accountAuthenticationEnv: accountAuthenticationEnv(operations),
    });

    expect(operations).toEqual(['d1', 'do']);
  });

  it('does not enable authentication when required claims complete on a suspended subject', async () => {
    const operations: string[] = [];
    const lifecycles: string[] = [];
    const state = {
      schemas: [makeSchema()],
      userCustomFields: new Map<string, Record<string, string>>([
        ['user-1', { department: 'Engineering' }],
      ]),
      lifecycleStates: new Map<string, string | null>([['user-1', 'incomplete']]),
      subjectLifecycleStates: new Map<string, string | null>([['user-1', 'suspended']]),
    };

    await syncUserLifecycleState({
      db: createMockCoreDb(state, operations),
      tenantId: 'default',
      userId: 'user-1',
      accountAuthenticationEnv: accountAuthenticationEnv(operations, lifecycles),
    });

    expect(operations).toEqual(['do', 'd1']);
    expect(lifecycles).toEqual(['suspended']);
  });

  it('repairs an older DO when the D1 lifecycle write already completed', async () => {
    const operations: string[] = [];
    const lifecycles: string[] = [];
    const state = {
      schemas: [makeSchema()],
      userCustomFields: new Map<string, Record<string, string>>([
        ['user-1', { department: 'Engineering' }],
      ]),
      lifecycleStates: new Map<string, string | null>([['user-1', 'active']]),
      accountUpdatedAt: new Map<string, number>([['user-1', 1_700_000_002_000]]),
    };

    await syncUserLifecycleState({
      db: createMockCoreDb(state, operations),
      tenantId: 'default',
      userId: 'user-1',
      accountAuthenticationEnv: accountAuthenticationEnv(operations, lifecycles, {
        lifecycle: 'inactive',
        lifecycleVersionMs: 1_700_000_001_000,
      }),
    });

    expect(operations).toEqual(['do']);
    expect(lifecycles).toEqual(['active']);
  });

  it('does not overwrite a newer restrictive DO from an older D1 lifecycle', async () => {
    const operations: string[] = [];
    const state = {
      schemas: [makeSchema()],
      userCustomFields: new Map<string, Record<string, string>>([
        ['user-1', { department: 'Engineering' }],
      ]),
      lifecycleStates: new Map<string, string | null>([['user-1', 'active']]),
      accountUpdatedAt: new Map<string, number>([['user-1', 1_700_000_002_000]]),
    };

    await expect(
      syncUserLifecycleState({
        db: createMockCoreDb(state, operations),
        tenantId: 'default',
        userId: 'user-1',
        accountAuthenticationEnv: accountAuthenticationEnv(operations, undefined, {
          lifecycle: 'suspended',
          lifecycleVersionMs: 1_700_000_003_000,
        }),
      })
    ).rejects.toThrow('account_authentication_lifecycle_reconciliation_conflict');
    expect(operations).toEqual([]);
  });
});
