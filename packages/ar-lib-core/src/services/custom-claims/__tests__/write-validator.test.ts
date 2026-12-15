import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '../../../db';
import {
  getMissingRequiredCustomClaims,
  persistCustomClaimWrite,
  validateCustomClaimWrite,
  type ValidatedCustomClaimWriteResult,
} from '../write-validator';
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

/** Model the durable boundary contract instead of treating its writes as successful no-ops. */
function mockBoundaryWrites() {
  const rows = new Map<
    string,
    { tenantId: string; userId: string; status: 'writing' | 'failed' }
  >();
  return (
    sql: string,
    params: unknown[] = []
  ): { success: boolean; rowsAffected: number } | undefined => {
    if (!sql.includes('service_group_write_boundaries')) return undefined;
    if (sql.startsWith('INSERT INTO')) {
      const [id, tenantId, userId] = params.map(String);
      if (rows.has(id)) throw new Error('mock_boundary_duplicate');
      rows.set(id, { tenantId, userId, status: 'writing' });
      return { success: true, rowsAffected: 1 };
    }
    const [tenantId, userId, id] = params.map(String);
    const row = rows.get(id);
    if (!row || row.tenantId !== tenantId || row.userId !== userId)
      return { success: true, rowsAffected: 0 };
    if (sql.startsWith('UPDATE')) {
      row.status = 'failed';
      return { success: true, rowsAffected: 1 };
    }
    if (sql.startsWith('DELETE')) {
      if (sql.includes("status='failed'") && row.status !== 'failed')
        return { success: true, rowsAffected: 0 };
      if (sql.includes("status='writing'") && row.status !== 'writing')
        return { success: true, rowsAffected: 0 };
      rows.delete(id);
      return { success: true, rowsAffected: 1 };
    }
    throw new Error('mock_boundary_statement_unknown');
  };
}

function createMockCoreDb(state: {
  schemas: CustomClaimSchema[];
  userCustomFields: Map<string, Record<string, string>>;
}) {
  const boundaryWrite = mockBoundaryWrites();
  const versions = new Map<string, number>();
  return {
    query: vi.fn(async (sql: string) => {
      if (sql.includes('FROM custom_claim_schemas')) {
        return state.schemas.filter(
          (schema) => schema.is_active === 1 && schema.operation_status === 'active'
        );
      }

      return [];
    }),
    queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
      if (
        sql.includes('SELECT id, primary_subject_id, registration_state FROM identity_accounts')
      ) {
        const userIdParam = typeof params?.[1] === 'string' ? params[1] : 'user-1';
        return {
          id: `account:${userIdParam}`,
          primary_subject_id: `subject:${userIdParam}`,
          registration_state: 'registered',
        };
      }
      if (sql.includes('SELECT registration_state FROM identity_accounts'))
        return { registration_state: 'registered' };
      if (sql.includes('SELECT custom_fields_json FROM identity_accounts')) {
        const [_tenantId, userId] = params ?? [];
        const values = state.userCustomFields.get(String(userId));
        return values
          ? { custom_fields_json: JSON.stringify(values) }
          : { custom_fields_json: '{}' };
      }
      if (sql.includes('custom_fields_json, version')) {
        const [_tenantId, userId] = params ?? [];
        const id = String(userId);
        return {
          id: `account:${id}`,
          account_type: 'user',
          lifecycle_state: 'active',
          registration_state: 'registered',
          directory_publication_state: 'pending',
          custom_fields_json: JSON.stringify(state.userCustomFields.get(id) || {}),
          version: versions.get(id) ?? 1,
        };
      }
      if (sql.includes('FROM custom_claim_schemas')) {
        const fieldKeys = (params ?? []).slice(1).map(String);
        return (
          state.schemas.find(
            (schema) => fieldKeys.includes(schema.field_key) && schema.operation_status !== 'active'
          ) ?? null
        );
      }

      return null;
    }),
    execute: vi.fn(async (sql: string, params?: unknown[]) => {
      const boundary = boundaryWrite(sql, params);
      if (boundary) return boundary;
      if (sql.includes('UPDATE identity_accounts') && sql.includes('SET custom_fields_json = ?')) {
        const [nextSerialized, nextVersion, _tenantId, accountId] = params ?? [];
        const userId = String(accountId).replace(/^account:/, '');
        const parsed = JSON.parse(String(nextSerialized)) as Record<
          string,
          { value?: string } | string
        >;
        const plain: Record<string, string> = {};
        for (const [k, v] of Object.entries(parsed)) {
          plain[k] = typeof v === 'string' ? v : String(v.value ?? '');
        }
        state.userCustomFields.set(userId, plain);
        versions.set(userId, Number(nextVersion));
        return { success: true, rowsAffected: 1 };
      }

      return { success: true, rowsAffected: 0 };
    }),
    transaction: vi.fn(),
    batch: vi.fn(async (statements: { sql: string; params?: unknown[] }[]) => {
      const results = [];
      for (const stmt of statements) {
        if (
          stmt.sql.includes('UPDATE identity_accounts') &&
          stmt.sql.includes('SET custom_fields_json = ?')
        ) {
          const [nextSerialized, nextVersion, _tenantId, accountId] = stmt.params ?? [];
          const userId = String(accountId).replace(/^account:/, '');
          const parsed = JSON.parse(String(nextSerialized)) as Record<
            string,
            { value?: string } | string
          >;
          const plain: Record<string, string> = {};
          for (const [k, v] of Object.entries(parsed)) {
            plain[k] = typeof v === 'string' ? v : String(v.value ?? '');
          }
          state.userCustomFields.set(userId, plain);
          versions.set(userId, Number(nextVersion));
        }
        results.push({ success: true, rowsAffected: 1 });
      }
      return results;
    }),
    isHealthy: vi.fn(),
    getType: vi.fn().mockReturnValue('mock'),
    close: vi.fn(),
  } as DatabaseAdapter;
}

function createMockPiiDb(state: { userCustomAttributes: Map<string, Record<string, unknown>> }) {
  const versions = new Map<string, number>();
  const execute = vi.fn(async (sql: string, params?: unknown[]) => {
    if (sql.includes('INSERT INTO account_pii_records')) {
      const [
        _tenantId,
        _accountId,
        userId,
        _subjectId,
        _email,
        _phone,
        _username,
        _name,
        _claims,
        customAttrsJson,
      ] = params ?? [];
      const uid = String(userId);
      state.userCustomAttributes.set(
        uid,
        JSON.parse(typeof customAttrsJson === 'string' ? customAttrsJson : '{}') as Record<
          string,
          unknown
        >
      );
      versions.set(uid, 1);
      return { success: true, rowsAffected: 1 };
    }
    if (sql.includes('UPDATE account_pii_records')) {
      const [
        _subjectId,
        _email,
        _phone,
        _username,
        _name,
        _claims,
        customAttrsJson,
        _snapshots,
        nextVersion,
        _now,
        _tenantId,
        accountId,
      ] = params ?? [];
      const uid = String(accountId).replace(/^account:/, '');
      state.userCustomAttributes.set(
        uid,
        JSON.parse(typeof customAttrsJson === 'string' ? customAttrsJson : '{}') as Record<
          string,
          unknown
        >
      );
      versions.set(uid, Number(nextVersion));
      return { success: true, rowsAffected: 1 };
    }
    if (sql.includes('INSERT INTO pii_event_outbox')) {
      return { success: true, rowsAffected: 1 };
    }
    return { success: true, rowsAffected: 0 };
  });
  return {
    query: vi.fn(async () => []),
    queryOne: vi.fn(async (sql: string, params?: unknown[]) => {
      if (sql.includes('FROM account_pii_records')) {
        const [_tenantId, userId] = params ?? [];
        const uid = String(userId);
        const attrs = state.userCustomAttributes.get(uid);
        if (!attrs) return null;
        return {
          tenant_id: String(_tenantId),
          account_id: `account:${uid}`,
          user_id: uid,
          subject_id: `subject:${uid}`,
          lifecycle_state: 'active',
          email: null,
          phone_number: null,
          preferred_username: null,
          display_name: null,
          claims_json: '{}',
          custom_attributes_json: JSON.stringify(attrs),
          webhook_snapshot_json: null,
          version: versions.get(uid) ?? 1,
          created_at: 1,
          updated_at: 1,
        };
      }
      return null;
    }),
    execute,
    transaction: vi.fn(),
    batch: vi.fn(async (statements: Array<{ sql: string; params?: unknown[] }>) =>
      Promise.all(statements.map((statement) => execute(statement.sql, statement.params)))
    ),
    isHealthy: vi.fn(),
    getType: vi.fn().mockReturnValue('mock'),
    close: vi.fn(),
  } as DatabaseAdapter;
}

describe('write-validator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('silently discards submitted fields that have no active schema', async () => {
    const state = {
      schemas: [makeSchema({ is_required: 0 })],
      userCustomFields: new Map<string, Record<string, string>>(),
    };
    const db = createMockCoreDb(state);

    const validation = await validateCustomClaimWrite({
      db,
      tenantId: 'default',
      userId: 'user-1',
      submitted: { unknown_from_idp: 'discard-me' },
      requireCompleteRecord: false,
    });

    expect(validation).toMatchObject({
      ok: true,
      nonPiiValues: {},
      piiValues: {},
      nonPiiKeysToDelete: [],
      piiKeysToDelete: [],
    });
    if (!validation.ok) throw new Error(validation.error);

    await persistCustomClaimWrite({
      db,
      tenantId: 'default',
      userId: 'user-1',
      validation,
    });

    expect(state.userCustomFields.get('user-1')).toBeUndefined();
    expect(db.execute).not.toHaveBeenCalled();
  });

  it('preserves existing required values during partial updates', async () => {
    const schemas = [
      makeSchema({ field_key: 'department', display_label: 'Department', is_required: 1 }),
      makeSchema({
        id: 'schema-2',
        field_key: 'title',
        display_label: 'Title',
        is_required: 0,
      }),
    ];
    const state = {
      schemas,
      userCustomFields: new Map([['user-1', { department: 'Engineering' }]]),
    };
    const db = createMockCoreDb(state);

    const result = await validateCustomClaimWrite({
      db,
      tenantId: 'default',
      userId: 'user-1',
      submitted: { title: 'Lead' },
      requireCompleteRecord: true,
      mergeExistingValues: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: true,
        nonPiiValues: { title: 'Lead' },
      })
    );
  });

  it('rejects full replace when a required field would be removed', async () => {
    const schemas = [makeSchema({ field_key: 'department', display_label: 'Department' })];
    const state = {
      schemas,
      userCustomFields: new Map([['user-1', { department: 'Engineering' }]]),
    };
    const db = createMockCoreDb(state);

    const result = await validateCustomClaimWrite({
      db,
      tenantId: 'default',
      userId: 'user-1',
      submitted: { title: 'Lead' },
      requireCompleteRecord: true,
      mergeExistingValues: false,
      deleteMissingFields: true,
    });

    expect(result).toEqual({
      ok: false,
      error: 'Department is required',
      missingRequiredFields: [
        {
          fieldKey: 'department',
          label: 'Department',
          fieldType: 'string',
        },
      ],
    });
  });

  it('loads schema metadata from schemaDb when storage and schema backends differ', async () => {
    const schemas = [makeSchema({ field_key: 'department', display_label: 'Department' })];
    const dataState = {
      schemas: [],
      userCustomFields: new Map<string, Record<string, string>>(),
    };
    const schemaState = {
      schemas,
      userCustomFields: new Map<string, Record<string, string>>(),
    };

    const result = await validateCustomClaimWrite({
      db: createMockCoreDb(dataState),
      schemaDb: createMockCoreDb(schemaState),
      tenantId: 'default',
      submitted: { department: 'Engineering' },
      requireCompleteRecord: true,
    });

    expect(result).toEqual(
      expect.objectContaining({
        ok: true,
        nonPiiValues: { department: 'Engineering' },
      })
    );
  });

  it('persists non-PII and PII values', async () => {
    const schemas = [
      makeSchema({ field_key: 'department', is_pii: 0, is_required: 0 }),
      makeSchema({
        id: 'schema-2',
        field_key: 'employeeNumber',
        display_label: 'Employee Number',
        is_pii: 1,
        is_required: 0,
      }),
    ];
    const coreState = {
      schemas,
      userCustomFields: new Map<string, Record<string, string>>(),
    };
    const piiState = {
      userCustomAttributes: new Map<string, Record<string, unknown>>(),
    };

    const validation: ValidatedCustomClaimWriteResult = {
      ok: true,
      schemas,
      nonPiiValues: { department: 'Sales' },
      piiValues: { employeeNumber: '42' },
      nonPiiKeysToDelete: [],
      piiKeysToDelete: [],
    };

    const coreDb = createMockCoreDb(coreState);
    const piiDb = createMockPiiDb(piiState);
    await persistCustomClaimWrite({
      db: coreDb,
      dbPii: piiDb,
      tenantId: 'default',
      userId: 'user-1',
      validation,
    });

    expect(piiDb.batch).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          sql: expect.stringContaining('INSERT INTO pii_event_outbox'),
          params: [
            expect.stringMatching(/^evt_[a-f0-9]+$/),
            'default',
            'user-1',
            expect.stringContaining('"event_type":"account.updated"'),
            expect.any(Number),
            expect.any(Number),
            // Gated on the snapshot text this attempt's CAS writes (its replaceable slot).
            'default',
            expect.any(String),
            expect.stringContaining('"slot:account.updated"'),
          ],
        }),
      ]),
      { retry: false }
    );
    const outbox = (piiDb.batch.mock.calls[0][0] as Array<{ sql: string; params: unknown[] }>).find(
      ({ sql }) => sql.includes('INSERT INTO pii_event_outbox')
    );
    // The gate text holds this attempt's own event id.
    expect(String(outbox?.params[8])).toContain(String(outbox?.params[0]));
    expect(coreDb.execute).not.toHaveBeenCalledWith(
      expect.stringContaining('INSERT INTO account_webhook_outbox'),
      expect.anything()
    );
    expect(coreState.userCustomFields.get('user-1')).toEqual({ department: 'Sales' });
    expect(piiState.userCustomAttributes.get('user-1')).toEqual({ employeeNumber: '42' });
  });

  it.each(['guest', 'registered'] as const)(
    'keeps %s PII-only changes and notifications in one batch',
    async (registrationState) => {
      const schemas = [makeSchema({ field_key: 'privateField', is_pii: 1, is_required: 0 })];
      const coreDb = createMockCoreDb({ schemas, userCustomFields: new Map() });
      vi.mocked(coreDb.queryOne).mockResolvedValue({ registration_state: registrationState });
      const piiDb = createMockPiiDb({ userCustomAttributes: new Map() });
      const params = {
        db: coreDb,
        dbPii: piiDb,
        tenantId: 'default',
        userId: 'user-1',
        validation: {
          ok: true as const,
          schemas,
          nonPiiValues: {},
          piiValues: { privateField: 'secret' },
          nonPiiKeysToDelete: [],
          piiKeysToDelete: [],
        },
      };
      await persistCustomClaimWrite(params);
      expect(
        vi
          .mocked(coreDb.execute)
          .mock.calls.every(([sql]) => sql.includes('service_group_write_boundaries'))
      ).toBe(true);
      const batch = vi.mocked(piiDb.batch).mock.calls[0][0];
      const notification = batch.find((statement) =>
        statement.sql.includes('INSERT INTO pii_event_outbox')
      );
      expect(JSON.stringify(notification?.params)).toContain('account.updated');
      expect(JSON.stringify(notification)).not.toContain('secret');
      expect(
        batch.some((statement) => statement.sql.includes('INSERT INTO account_pii_records'))
      ).toBe(true);
      vi.mocked(piiDb.batch).mockRejectedValueOnce(new Error('transaction rolled back'));
      await expect(persistCustomClaimWrite(params)).rejects.toThrow('transaction rolled back');
    }
  );

  it('deletes cleared fields from both storage locations', async () => {
    const schemas = [
      makeSchema({ field_key: 'department', is_pii: 0, is_required: 0 }),
      makeSchema({
        id: 'schema-2',
        field_key: 'employeeNumber',
        display_label: 'Employee Number',
        is_pii: 1,
        is_required: 0,
      }),
    ];
    const coreState = {
      schemas,
      userCustomFields: new Map([['user-1', { department: 'Sales' }]]),
    };
    const piiState = {
      userCustomAttributes: new Map([['user-1', { employeeNumber: '42' }]]),
    };

    const validation: ValidatedCustomClaimWriteResult = {
      ok: true,
      schemas,
      nonPiiValues: {},
      piiValues: {},
      nonPiiKeysToDelete: ['department'],
      piiKeysToDelete: ['employeeNumber'],
    };

    await persistCustomClaimWrite({
      db: createMockCoreDb(coreState),
      dbPii: createMockPiiDb(piiState),
      tenantId: 'default',
      userId: 'user-1',
      validation,
    });

    expect(coreState.userCustomFields.get('user-1')).toEqual({});
    expect(piiState.userCustomAttributes.get('user-1')).toEqual({});
  });

  it('returns all missing required custom claims for an existing user', async () => {
    const schemas = [
      makeSchema({ field_key: 'department', display_label: 'Department', is_required: 1 }),
      makeSchema({
        id: 'schema-2',
        field_key: 'employeeNumber',
        display_label: 'Employee Number',
        is_pii: 1,
        is_required: 1,
      }),
      makeSchema({
        id: 'schema-3',
        field_key: 'title',
        display_label: 'Title',
        is_required: 0,
      }),
    ];
    const coreState = {
      schemas,
      userCustomFields: new Map([['user-1', { department: 'Engineering' }]]),
    };
    const piiState = {
      userCustomAttributes: new Map<string, Record<string, unknown>>(),
    };

    const missing = await getMissingRequiredCustomClaims({
      db: createMockCoreDb(coreState),
      dbPii: createMockPiiDb(piiState),
      tenantId: 'default',
      userId: 'user-1',
    });

    expect(missing).toEqual([
      {
        fieldKey: 'employeeNumber',
        label: 'Employee Number',
        fieldType: 'string',
      },
    ]);
  });

  it('validates and serializes multi-valued fields as JSON arrays', async () => {
    const schemas = [
      makeSchema({
        field_key: 'roles',
        display_label: 'Roles',
        cardinality: 'multi',
        is_required: 0,
      }),
    ];
    const state = {
      schemas,
      userCustomFields: new Map<string, Record<string, string>>(),
    };

    await expect(
      validateCustomClaimWrite({
        db: createMockCoreDb(state),
        tenantId: 'default',
        submitted: { roles: ['admin', 'auditor', 'admin'] },
      })
    ).resolves.toEqual(
      expect.objectContaining({ ok: true, nonPiiValues: { roles: '["admin","auditor"]' } })
    );
    await expect(
      validateCustomClaimWrite({
        db: createMockCoreDb(state),
        tenantId: 'default',
        submitted: { roles: 'admin' },
      })
    ).resolves.toEqual({ ok: false, error: 'Roles must be an array' });
  });

  it('rejects writes while a submitted schema is being reconfigured', async () => {
    const state = {
      schemas: [
        makeSchema({
          field_key: 'roles',
          display_label: 'Roles',
          cardinality: 'multi',
          operation_status: 'reconfiguring',
        }),
      ],
      userCustomFields: new Map<string, Record<string, string>>(),
    };

    await expect(
      validateCustomClaimWrite({
        db: createMockCoreDb(state),
        tenantId: 'default',
        submitted: { roles: ['admin'] },
      })
    ).resolves.toEqual({
      ok: false,
      error: 'Roles is temporarily unavailable while its schema is being modified',
    });
  });

  it('rechecks schema state immediately before persistence', async () => {
    const expectedSchema = makeSchema({
      field_key: 'roles',
      display_label: 'Roles',
      cardinality: 'multi',
      is_required: 0,
    });
    const schemaDb = createMockCoreDb({
      schemas: [{ ...expectedSchema, operation_status: 'reconfiguring' }],
      userCustomFields: new Map<string, Record<string, string>>(),
    });
    const dataDb = createMockCoreDb({
      schemas: [],
      userCustomFields: new Map<string, Record<string, string>>(),
    });

    await expect(
      persistCustomClaimWrite({
        db: dataDb,
        schemaDb,
        tenantId: 'default',
        userId: 'user-1',
        validation: {
          ok: true,
          schemas: [expectedSchema],
          nonPiiValues: { roles: '["admin"]' },
          piiValues: {},
          nonPiiKeysToDelete: [],
          piiKeysToDelete: [],
        },
      })
    ).rejects.toThrow('custom_claim_schema_changed_during_write:roles');
    expect(dataDb.execute).not.toHaveBeenCalled();
  });
});
