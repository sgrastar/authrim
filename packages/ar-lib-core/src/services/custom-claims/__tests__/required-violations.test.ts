import { describe, expect, it, vi } from 'vitest';
import type { D1Database } from '@cloudflare/workers-types';
import type { DatabaseAdapter } from '../../../db';
import { getRequiredCustomClaimViolationStatuses } from '../required-violations';
import { setUserLifecycleState } from '../user-lifecycle';

// The lifecycle write itself (AccountLifecycleService, audited) is covered in user-lifecycle.test.ts.
vi.mock('../user-lifecycle', () => ({
  setUserLifecycleState: vi.fn(async (params: { lifecycleState: string }) => params.lifecycleState),
}));
import { createMemoryAccountLifecycleAuditStore } from '../../account-lifecycle/audit-memory';
import { systemLifecycleAuditActor } from '../../account-lifecycle/audit';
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

function createMockCoreDb(state: {
  schemas: CustomClaimSchema[];
  userCustomFields: Map<string, Record<string, string>>;
  lifecycleStates: Map<string, string | null>;
}) {
  return {
    prepare: vi.fn((sql: string) => ({
      bind: vi.fn((...args: any[]) => ({
        all: vi.fn(async () => {
          if (sql.includes('FROM custom_claim_schemas')) {
            return { results: state.schemas };
          }

          if (sql.includes('SELECT user_id, custom_fields_json')) {
            const [_tenantId, ...userIds] = args;
            const results = userIds.map((userId: string) => ({
              user_id: userId,
              custom_fields_json: JSON.stringify(state.userCustomFields.get(userId) || {}),
            }));
            return { results };
          }

          return { results: [] };
        }),
        first: vi.fn(async () => {
          if (sql.includes('FROM identity_accounts account')) {
            const [userId] = args;
            return {
              id: `account-${userId}`,
              lifecycle_state: state.lifecycleStates.get(userId) ?? null,
              subject_lifecycle_state: 'active',
              directory_publication_state: 'active',
            };
          }

          return null;
        }),
        run: vi.fn(async () => {
          if (sql.includes('UPDATE identity_accounts SET lifecycle_state = ?')) {
            const [lifecycleState, _updatedAt, accountId] = args;
            const userId = String(accountId).replace(/^account-/, '');
            state.lifecycleStates.set(userId, lifecycleState);
            return { success: true, meta: { changes: 1 } };
          }

          return { success: true };
        }),
      })),
    })),
  } as unknown as D1Database;
}

describe('required-violations', () => {
  it('loads required PII fields from account_pii_records.custom_attributes_json', async () => {
    const state = {
      schemas: [makeSchema({ field_key: 'tax_id', display_label: 'Tax ID', is_pii: 1 })],
      userCustomFields: new Map<string, Record<string, string>>(),
      lifecycleStates: new Map<string, string | null>(),
    };
    const piiAdapter = {
      query: vi.fn().mockResolvedValue([
        {
          user_id: 'user-1',
          custom_attributes_json: JSON.stringify({ tax_id: 'TX-123' }),
        },
      ]),
      queryOne: vi.fn(),
      execute: vi.fn(),
      transaction: vi.fn(),
      batch: vi.fn(),
      isHealthy: vi.fn(),
      getType: vi.fn(() => 'mock'),
      close: vi.fn(),
    } as unknown as DatabaseAdapter;

    const result = await getRequiredCustomClaimViolationStatuses({
      db: createMockCoreDb(state),
      dbPii: piiAdapter,
      tenantId: 'default',
      userIds: ['user-1'],
    });

    expect(result.users[0]).toMatchObject({ lifecycleState: 'active', missingRequiredFields: [] });
    expect(piiAdapter.query).toHaveBeenCalledWith(
      expect.stringContaining('FROM account_pii_records'),
      ['default', 'user-1']
    );
  });

  it('returns missing required fields per user and can sync lifecycle_state', async () => {
    const state = {
      schemas: [makeSchema()],
      userCustomFields: new Map<string, Record<string, string>>([
        ['user-2', { department: 'Engineering' }],
      ]),
      lifecycleStates: new Map<string, string | null>([
        ['user-1', 'active'],
        ['user-2', 'incomplete'],
      ]),
    };

    const lifecycleAudit = {
      store: createMemoryAccountLifecycleAuditStore(),
      action: 'user.lifecycle_changed' as const,
      actor: systemLifecycleAuditActor('test'),
    };
    const result = await getRequiredCustomClaimViolationStatuses({
      db: createMockCoreDb(state),
      tenantId: 'default',
      userIds: ['user-1', 'user-2'],
      syncLifecycleState: true,
      lifecycleAudit,
    });

    expect(result.requiredSchemaCount).toBe(1);
    expect(result.users).toEqual([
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
    ]);
    // Each account's stage is set through the audited lifecycle write.
    expect(vi.mocked(setUserLifecycleState).mock.calls.map(([params]) => params)).toEqual([
      expect.objectContaining({ userId: 'user-1', lifecycleState: 'incomplete', lifecycleAudit }),
      expect.objectContaining({ userId: 'user-2', lifecycleState: 'active', lifecycleAudit }),
    ]);
  });

  it('refuses to sync without the lifecycle audit (fail closed)', async () => {
    await expect(
      getRequiredCustomClaimViolationStatuses({
        db: createMockCoreDb({
          schemas: [makeSchema()],
          userCustomFields: new Map(),
          lifecycleStates: new Map(),
        }),
        tenantId: 'default',
        userIds: ['user-1'],
        syncLifecycleState: true,
      })
    ).rejects.toThrow('account_lifecycle_audit_unavailable');
  });
});
