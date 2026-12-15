import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { TRANSFORM_LIMITS, executeTransformStep } from '@authrim/ar-lib-field-mapping/authoring';
import type {
  DatabaseAdapter,
  ExecuteResult,
  Env,
  HealthStatus,
  PreparedStatement,
  TransactionContext,
} from '@authrim/ar-lib-core';
import {
  adminIdentityMappingAttributeFieldCreateHandler,
  adminIdentityMappingAttributeGroupCreateHandler,
  adminIdentityMappingDestinationProfileCreateHandler,
  adminIdentityMappingProtocolSchemasListHandler,
  adminIdentityMappingFederationMetadataDocumentsListHandler,
  adminIdentityMappingFederationTrustSourceEntitiesHandler,
  adminIdentityMappingFederationTrustSourceGetHandler,
  groupFederationEntityKeywords,
  adminIdentityMappingFederationTrustSourceRefreshHistoryHandler,
  adminIdentityMappingFederationTrustSourceUpdateHandler,
  adminIdentityMappingReviewTasksListHandler,
  adminIdentityMappingSchemaReadinessHandler,
  IdentityMappingControlPlaneRepository as BaseRepository,
} from '../identity-mapping-control-plane';
import {
  adminIdentityFieldMappingSetsListHandler,
  adminIdentityFieldMappingSetCreateHandler,
} from './helpers/legacy-mapping-set-steps';

// Admin operations are recorded through the forwarding shim (see the helper).
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));

const logCalls = vi.hoisted(() => ({ emit: vi.fn(), prepare: vi.fn(), publication: vi.fn() }));
const federationSideEffects = vi.hoisted(() => ({
  bump: vi.fn(async () => {}),
  audit: vi.fn(async () => {}),
}));
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  bumpAuthenticationMethodsCacheRevision: (...args: unknown[]) =>
    federationSideEffects.bump(...(args as [])),
  createAuditLogFromContext: (...args: unknown[]) => federationSideEffects.audit(...(args as [])),
}));
// The step-up gate has its own tests; here it lets the federation write through.
vi.mock('../admin-step-up-gate', async (original) => ({
  ...(await original<typeof import('../admin-step-up-gate')>()),
  requireAdminStepUp: async () => null,
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-emitter', () => ({
  emitLogIcebergRow: logCalls.emit,
  prepareLogIcebergRowWrite: async (...args: unknown[]) => {
    logCalls.prepare(...args);
    return { statements: [], dispatch: async () => {} };
  },
}));
vi.mock('@authrim/ar-lib-core/services/log-iceberg-core-publication', async (original) => ({
  ...(await original<
    typeof import('@authrim/ar-lib-core/services/log-iceberg-core-publication')
  >()),
  prepareCoreLogPublication: async (...args: unknown[]) => {
    logCalls.publication(...args);
    return {
      publicationId: 'unit-publication',
      state: 'prepared',
      wrapBusinessBatch: (statements: PreparedStatement[]) => statements,
      dispatch: async () => {},
    };
  },
}));
class IdentityMappingControlPlaneRepository extends BaseRepository {
  constructor(...args: ConstructorParameters<typeof BaseRepository>) {
    super(
      args[0],
      args[1],
      args[2] ?? args[0],
      args[3],
      args[4] ?? ({} as Env),
      args[5] ?? {
        environmentId: 'test',
        tenantId: 'tenant_a',
        bindingRef: 'DB',
        databaseId: 'source-db',
        provider: 'd1',
        generation: 1,
        bindingRouteGeneration: 1,
        dataRole: 'tenant_core/default',
        residencyPartition: 'default',
        shardId: 'default',
        shardGroup: 'default',
        shardIndex: 0,
      },
      args[6],
      // Unless a test says otherwise, every subject's memberships are in the metadata database.
      args[7] ??
        (async (_tenantId, id) => {
          const subjectId = id.subjectId ?? id.accountId?.replace(/^account:/u, '');
          return subjectId
            ? { subjectId, accountId: `account:${subjectId}`, account: args[2] ?? args[0] }
            : null;
        })
    );
  }
}

beforeEach(() => {
  logCalls.emit.mockClear();
  logCalls.prepare.mockClear();
  logCalls.publication.mockClear();
});

interface RecordedExecute {
  sql: string;
  params: unknown[];
}

interface RecordedQuery {
  sql: string;
  params: unknown[];
}

// Vitest types asymmetric matcher results as any; expected values can remain opaque.
function stringContaining(value: string): unknown {
  return expect.stringContaining(value);
}

function objectContaining(value: Record<string, unknown>): unknown {
  return expect.objectContaining(value);
}

function createAdapter(options: {
  queryRows?: Record<string, unknown>[];
  queryRowSets?: Record<string, unknown>[][];
  queryOneRows?: Array<Record<string, unknown> | null>;
  /** Rows each write reports (1 unless said otherwise). */
  rowsAffected?: number;
  /** Rows a given write reports instead, when the database's answer depends on the statement. */
  rowsAffectedFor?: (sql: string) => number | undefined;
}): DatabaseAdapter & {
  executes: RecordedExecute[];
  queries: RecordedQuery[];
  batches: PreparedStatement[][];
} {
  const executes: RecordedExecute[] = [];
  const queries: RecordedQuery[] = [];
  const batches: PreparedStatement[][] = [];
  const queryRows = [...(options.queryRows ?? [])];
  const queryRowSets = [...(options.queryRowSets ?? [])];
  const queryOneRows = [...(options.queryOneRows ?? [])];
  const executeResult: ExecuteResult = { rowsAffected: options.rowsAffected ?? 1, success: true };
  return {
    executes,
    queries,
    batches,
    async query<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      queries.push({ sql, params });
      if (queryRowSets.length > 0) {
        return queryRowSets.shift() as T[];
      }
      return queryRows as T[];
    },
    async queryOne<T>(sql: string): Promise<T | null> {
      if (sql.includes('FROM core_audit_events')) return { state: 'committed' } as T;
      return (queryOneRows.shift() ?? null) as T | null;
    },
    async execute(sql: string, params: unknown[] = []): Promise<ExecuteResult> {
      executes.push({ sql, params });
      const rowsAffected = options.rowsAffectedFor?.(sql);
      return rowsAffected === undefined ? executeResult : { ...executeResult, rowsAffected };
    },
    async transaction<T>(fn: (tx: TransactionContext) => Promise<T>): Promise<T> {
      return fn(this);
    },
    async batch(statements: PreparedStatement[]): Promise<ExecuteResult[]> {
      batches.push(statements);
      return Promise.all(
        statements.map((statement) => this.execute(statement.sql, statement.params ?? []))
      );
    },
    async isHealthy(): Promise<HealthStatus> {
      return { healthy: true, latencyMs: 1, type: 'test' };
    },
    getType(): string {
      return 'test';
    },
    async close(): Promise<void> {},
  };
}

function createIdentityMappingApiApp(coreAdapter: DatabaseAdapter) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.set('tenantId' as never, 'tenant_a' as never);
    c.set(
      'tenantMetadataContext' as never,
      { tenantId: 'tenant_a', coreDb: coreAdapter, route: {} } as never
    );
    await next();
  });
  return app;
}

const catalogEntry = {
  id: 'field.canonical.email',
  namespace: 'authrim.profile',
  path: 'email',
  targetType: 'canonical' as const,
  valueType: 'string',
  cardinality: 'single' as const,
  classification: 'pii' as const,
  uiGroupKey: 'contact',
  uiGroupLabel: 'Contact',
  uiGroupOrder: 20,
  uiFieldOrder: 10,
  examples: ['john@example.com'],
  note: 'Primary verified email address.',
  required: true,
};

describe('IdentityMappingControlPlaneRepository catalog operations', () => {
  it('stores deterministic catalog metadata and entries', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const result = await repository.createCatalog('tenant_a', {
      catalogKey: 'default',
      displayName: 'Default Catalog',
      versionLabel: '2026-05-28',
      entries: [catalogEntry],
      customEntries: [
        {
          customKey: 'custom.department',
          displayName: 'Department',
          valueType: 'string',
          classification: 'internal',
        },
      ],
    });

    expect(result.catalogKey).toBe('default');
    expect(result.activeVersion.bundleHash).toMatch(/^[a-f0-9]{64}$/);
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO schema_catalogs'),
      expect.stringContaining('INSERT INTO schema_catalog_versions'),
      expect.stringContaining('INSERT INTO schema_catalog_versions'),
    ]);
    expect(JSON.parse(String(adapter.executes[1].params[6]))).toEqual([
      expect.objectContaining({
        ui_group_key: 'contact',
        ui_group_label: 'Contact',
        ui_group_order: 20,
        ui_field_order: 10,
        examples_json: '["john@example.com"]',
        note: 'Primary verified email address.',
        validation_json: '{"required":true}',
      }),
    ]);
  });

  it('rejects custom fields that shadow built-in catalog fields', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createCatalog('tenant_a', {
        catalogKey: 'default',
        displayName: 'Default Catalog',
        versionLabel: '2026-05-28',
        entries: [catalogEntry],
        customEntries: [
          {
            customKey: 'field.canonical.email',
            displayName: 'Email Shadow',
            valueType: 'string',
          },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects OIDC catalog entries for authorization-server protocol claims', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createCatalog('tenant_a', {
        catalogKey: 'unsafe-oidc',
        displayName: 'Unsafe OIDC Catalog',
        versionLabel: 'v1',
        entries: [
          {
            ...catalogEntry,
            id: 'field.oidc.acr',
            namespace: 'oidc.claim',
            path: 'acr',
            targetType: 'destination-only',
          },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('lists catalog entries with catalog summaries', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'catalog_1',
          tenant_id: 'tenant_a',
          catalog_key: 'default',
          display_name: 'Default Catalog',
          lifecycle_state: 'active',
          version_id: 'version_1',
          version_label: 'v1',
          bundle_hash: 'hash_1',
          entry_id: 'entry_1',
          stable_field_id: 'field.canonical.email',
          namespace: 'authrim.profile',
          path: 'email',
          target_taxonomy: 'canonical',
          value_type: 'string',
          cardinality: 'single',
          classification: 'pii',
          aliases_json: '[{"namespace":"oidc","path":"email"}]',
          ui_group_key: 'contact',
          ui_group_label: 'Contact',
          ui_group_order: 20,
          ui_field_order: 10,
          examples_json: '["john@example.com"]',
          note: 'Primary verified email address.',
          validation_json:
            '{"allowedValues":["student","faculty"],"valueMultiplicity":"multi","nullable":false,"required":true}',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const catalogs = await repository.listCatalogs('tenant_a');

    expect(catalogs).toEqual([
      expect.objectContaining({
        id: 'catalog_1',
        entries: [
          {
            id: 'entry_1',
            stableFieldId: 'field.canonical.email',
            namespace: 'authrim.profile',
            path: 'email',
            targetTaxonomy: 'canonical',
            valueType: 'string',
            cardinality: 'single',
            classification: 'pii',
            aliases: [{ namespace: 'oidc', path: 'email' }],
            uiGroupKey: 'contact',
            uiGroupLabel: 'Contact',
            uiGroupOrder: 20,
            uiFieldOrder: 10,
            examples: ['john@example.com'],
            note: 'Primary verified email address.',
            allowedValues: ['student', 'faculty'],
            valueMultiplicity: 'multi',
            nullable: false,
            required: true,
          },
        ],
      }),
    ]);
  });

  it('derives the default canonical catalog from active custom claim schemas', async () => {
    const adminAdapter = createAdapter({
      queryRowSets: [
        [
          {
            id: 'system_default_canonical_catalog',
            tenant_id: 'tenant_a',
            catalog_key: 'authrim.default_canonical',
            display_name: 'Stale Canonical Catalog',
            lifecycle_state: 'active',
            version_id: 'stale_version',
            version_label: 'stale',
            bundle_hash: 'stale_hash',
            entry_id: 'stale_address',
            stable_field_id: 'field.canonical.address',
            namespace: 'authrim.canonical',
            path: 'address',
            target_taxonomy: 'canonical',
            value_type: 'string',
            cardinality: 'single',
            classification: 'pii',
            aliases_json: null,
            validation_json: null,
            ui_group_key: 'address',
            ui_group_label: 'Address',
            ui_group_order: 30,
            ui_field_order: 1,
            examples_json: '["Tokyo"]',
            note: null,
          },
        ],
      ],
    });
    const coreAdapter = createAdapter({
      queryRowSets: [
        [
          {
            id: 'schema_name',
            field_key: 'name',
            active_field_key: 'name',
            display_label: 'Full Name',
            field_type: 'string',
            is_pii: 1,
            is_required: 0,
            validation_rules: null,
            description: 'OIDC profile claim: full display name.',
            display_order: 1,
            ui_group_key: 'profile',
            ui_group_label: 'Profile',
            ui_group_order: 10,
            ui_field_order: 1,
            examples_json: '{"values":["John Doe","山田 太郎"]}',
            schema_version: 1,
          },
          {
            id: 'schema_locale',
            field_key: 'locale',
            active_field_key: 'locale',
            display_label: 'Locale',
            field_type: 'enum',
            is_pii: 0,
            is_required: 0,
            validation_rules: '{"enum_values":["ja-JP","en-US"]}',
            description: 'OIDC profile claim: locale.',
            display_order: 12,
            ui_group_key: 'profile',
            ui_group_label: 'Profile',
            ui_group_order: 10,
            ui_field_order: 12,
            examples_json: '{"values":["ja-JP","en-US"]}',
            schema_version: 2,
          },
          {
            id: 'schema_email',
            field_key: 'email',
            active_field_key: 'email',
            display_label: 'Email',
            field_type: 'string',
            is_pii: 1,
            is_required: 1,
            validation_rules: null,
            description: 'OIDC email claim.',
            display_order: 20,
            ui_group_key: 'contact',
            ui_group_label: 'Contact',
            ui_group_order: 20,
            ui_field_order: 1,
            examples_json: '{"values":["john@example.com"]}',
            schema_version: 1,
          },
          {
            id: 'schema_email_verified',
            field_key: 'email_verified',
            active_field_key: 'email_verified',
            display_label: 'Email Verified',
            field_type: 'boolean',
            is_pii: 0,
            is_required: 0,
            validation_rules: null,
            description: 'OIDC email verification claim.',
            display_order: 21,
            ui_group_key: 'contact',
            ui_group_label: 'Contact',
            ui_group_order: 20,
            ui_field_order: 2,
            examples_json: '{"values":[true]}',
            schema_version: 1,
          },
        ],
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(
      adminAdapter,
      () => 1000,
      coreAdapter
    );

    const catalogs = await repository.listCatalogs('tenant_a');

    expect(adminAdapter.queries[0].sql).toContain('FROM schema_catalogs');
    expect(coreAdapter.queries[0].sql).toContain('FROM custom_claim_schemas');
    expect(catalogs).toHaveLength(1);
    expect(catalogs[0]).toMatchObject({
      id: 'system_default_canonical_catalog',
      catalogKey: 'authrim.default_canonical',
      displayName: 'Authrim Default Canonical Catalog',
      versionLabel: 'v2',
    });
    expect(catalogs[0].entries.map((entry) => entry.path)).toEqual([
      'name',
      'locale',
      'email',
      'email_verified',
    ]);
    expect(catalogs[0].entries.map((entry) => entry.path)).not.toContain('address');
    expect(catalogs[0].entries.find((entry) => entry.path === 'name')?.examples).toEqual([
      'John Doe',
      '山田 太郎',
    ]);
    expect(catalogs[0].entries.find((entry) => entry.path === 'name')).toMatchObject({
      required: false,
      nullable: true,
    });
    expect(catalogs[0].entries.find((entry) => entry.path === 'locale')).toMatchObject({
      valueType: 'string',
      allowedValues: ['ja-JP', 'en-US'],
    });
    expect(catalogs[0].entries.find((entry) => entry.path === 'email')).toMatchObject({
      classification: 'pii',
      required: true,
      nullable: false,
    });
  });

  it('deletes inactive policy sets with their control-plane children', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'field_mapping_1',
          tenant_id: 'tenant_a',
          field_mapping_key: 'library',
          display_name: 'Library policy',
          description: null,
          owner_scope_type: 'tenant',
          owner_scope_id: null,
          lifecycle_state: 'draft',
          active_version_id: null,
          activations_json: '[]',
          created_at: 1000,
          updated_at: 1000,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const result = await repository.deleteFieldMappingSet('tenant_a', 'field_mapping_1');

    expect(result).toEqual({
      id: 'field_mapping_1',
      tenantId: 'tenant_a',
      deleted: true,
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('DELETE FROM field_mapping_versions'),
      expect.stringContaining('DELETE FROM field_mapping_sets'),
    ]);
  });

  it('rejects deleting active policy sets', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'field_mapping_1',
          tenant_id: 'tenant_a',
          field_mapping_key: 'library',
          display_name: 'Library policy',
          description: null,
          owner_scope_type: 'tenant',
          owner_scope_id: null,
          lifecycle_state: 'active',
          active_version_id: 'field_mapping_version_1',
          activations_json: JSON.stringify([
            {
              id: 'mapping_activation_1',
              field_mapping_version_id: 'field_mapping_version_1',
              lifecycle_state: 'active',
            },
          ]),
          created_at: 1000,
          updated_at: 1000,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.deleteFieldMappingSet('tenant_a', 'field_mapping_1')
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    });
    expect(adapter.executes).toHaveLength(0);
  });
});

describe('IdentityMappingControlPlaneRepository source profiles', () => {
  it('selects the newest created source version when lifecycle timestamps tie', async () => {
    const adapter = createAdapter({ queryRows: [] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await repository.listSourceProfiles('tenant_a');

    expect(adapter.queries[0]?.sql).toContain(
      'ORDER BY latest.updated_at DESC, latest.created_at DESC, latest.id DESC'
    );
  });

  it('includes built-in directory facts as an external schema', async () => {
    const adapter = createAdapter({ queryRows: [] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const schemas = await repository.listExternalSchemas('tenant_a');

    expect(schemas[0]).toMatchObject({
      id: 'builtin_directory_facts',
      tenantId: 'tenant_a',
      sourceType: 'directory',
      sourceId: 'wordwarden',
      schemaKey: 'directory-facts',
      lifecycleState: 'active',
    });
    expect(JSON.stringify(schemas[0]?.schema)).toContain('directory.identity.subject');
  });

  it('parses CSV into a schema-only draft without persisting raw sampled values', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    const contentBase64 = btoa('Email,TaxId\nalice@example.test,123-45-6789');

    const result = await repository.parseCsvSourceProfile('tenant_a', {
      contentBase64,
      encoding: 'utf-8',
      parserOptions: { headerMode: 'first_row' },
      sourceMetadata: { fileName: 'users.csv' },
    });

    expect(result.schema.summary.blockingWarningCount).toBe(2);
    expect(adapter.executes[0]?.sql).toContain('INSERT INTO mapping_profile_versions');
    expect(JSON.stringify(adapter.executes[0]?.params)).not.toContain('alice@example.test');
    expect(JSON.stringify(adapter.executes[0]?.params)).not.toContain('123-45-6789');
    expect(JSON.parse(String(adapter.executes[0]?.params[5]))).toMatchObject({
      source_metadata: {
        rawContentPersisted: false,
      },
    });
  });

  it('rejects CSV source profile parse payloads above the encoded size budget', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.parseCsvSourceProfile('tenant_a', {
        contentBase64: 'A'.repeat(2_800_000),
        encoding: 'utf-8',
        parserOptions: { headerMode: 'first_row' },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects CSV parser row and column limits above the profile budget', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.parseCsvSourceProfile('tenant_a', {
        contentBase64: btoa('Email\nalice@example.test'),
        encoding: 'utf-8',
        parserOptions: { headerMode: 'first_row', maxRows: 1001 },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });

    await expect(
      repository.parseCsvSourceProfile('tenant_a', {
        contentBase64: btoa('Email\nalice@example.test'),
        encoding: 'utf-8',
        parserOptions: { headerMode: 'first_row', maxColumns: 501 },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('creates, reviews, and activates CSV source profile versions', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        null,
        {
          warning_summary_json: '{"blockingWarningCount":1,"confirmedBlockingWarningCount":1}',
          lifecycle_state: 'draft',
        },
        {
          lifecycle_state: 'reviewed',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const created = await repository.createSourceProfile('tenant_a', {
      sourceType: 'csv',
      profileKey: 'workday_csv',
      displayName: 'Workday CSV',
      schema: {
        sourceType: 'csv',
        columns: [{ stableColumnId: 'csv.email.1', headerName: 'Email' }],
      },
      warningSummary: {
        blockingWarningCount: 1,
        confirmedBlockingWarningCount: 1,
      },
    });

    await repository.reviewSourceProfileVersion('tenant_a', created.id, created.version.id);
    await repository.activateSourceProfileVersion('tenant_a', created.id, created.version.id);

    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO mapping_profiles'),
      expect.stringContaining('INSERT INTO mapping_profile_versions'),
      expect.stringContaining('UPDATE mapping_profile_versions'),
      expect.stringContaining('UPDATE mapping_profile_versions'),
      expect.stringContaining('UPDATE mapping_profile_versions'),
      expect.stringContaining('UPDATE mapping_profiles'),
    ]);
  });

  it('creates a tenant-managed SCIM source profile from template schema metadata', async () => {
    const adapter = createAdapter({ queryOneRows: [null] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const created = await repository.createSourceProfile('tenant_a', {
      sourceType: 'scim',
      profileKey: 'scim_enterprise_user',
      displayName: 'SCIM Enterprise User',
      schema: {
        sourceType: 'scim',
        resourceType: 'User',
        schemaUris: [
          'urn:ietf:params:scim:schemas:core:2.0:User',
          'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User',
        ],
        attributes: [
          {
            name: 'userName',
            label: 'User name',
            type: 'string',
            required: true,
            mappingRequired: true,
          },
          {
            name: 'enterprise.employeeNumber',
            label: 'Employee number',
            type: 'string',
          },
        ],
      },
    });

    expect(created).toMatchObject({
      sourceType: 'scim',
      profileKey: 'scim_enterprise_user',
      version: {
        lifecycleState: 'draft',
        schema: {
          sourceType: 'scim',
          resourceType: 'User',
        },
      },
    });
    expect(adapter.executes[0]?.params?.[2]).toBe('scim');
  });

  it('rejects a non-boolean mappingRequired source field flag', async () => {
    const adapter = createAdapter({ queryOneRows: [null] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createSourceProfile('tenant_a', {
        sourceType: 'scim',
        profileKey: 'invalid_mapping_required',
        displayName: 'Invalid mapping required',
        schema: {
          sourceType: 'scim',
          attributes: [{ name: 'userName', mappingRequired: 'yes' }],
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: stringContaining('mappingRequired must be boolean'),
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('blocks review until PII and regulated candidates are confirmed', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          warning_summary_json: '{"blockingWarningCount":2,"confirmedBlockingWarningCount":1}',
          lifecycle_state: 'draft',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.reviewSourceProfileVersion('tenant_a', 'profile_1', 'version_1')
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects duplicate source profile keys before hitting database constraints', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ id: 'existing_source_profile' }],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createSourceProfile('tenant_a', {
        sourceType: 'csv',
        profileKey: 'workday_csv',
        displayName: 'Workday CSV',
        schema: {
          sourceType: 'csv',
          columns: [{ stableColumnId: 'csv.email.1', headerName: 'Email' }],
        },
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('updates CSV source profiles by adding a new draft version', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'source_profile_1',
          source_type: 'csv',
          profile_key: 'workday_csv',
          display_name: 'Workday CSV',
          lifecycle_state: 'draft',
          active_version_id: null,
        },
        null,
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const updated = await repository.updateSourceProfile('tenant_a', 'source_profile_1', {
      sourceType: 'csv',
      profileKey: 'workday_csv_v2',
      displayName: 'Workday CSV v2',
      versionLabel: 'v2',
      schema: {
        sourceType: 'csv',
        columns: [{ stableColumnId: 'csv.email.1', headerName: 'Email' }],
      },
      warningSummary: {
        blockingWarningCount: 0,
      },
    });

    expect(updated).toMatchObject({
      id: 'source_profile_1',
      profileKey: 'workday_csv_v2',
      displayName: 'Workday CSV v2',
      lifecycleState: 'draft',
      version: {
        versionLabel: 'v2',
        lifecycleState: 'draft',
      },
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('UPDATE mapping_profiles'),
      expect.stringContaining('INSERT INTO mapping_profile_versions'),
    ]);
    expect(adapter.executes[0].params).toEqual([
      'csv',
      'workday_csv_v2',
      'Workday CSV v2',
      'draft',
      1000,
      'tenant_a',
      'source_profile_1',
      'draft',
      '',
    ]);
  });

  it('rejects oversized source profile schema JSON before stable hashing', async () => {
    const adapter = createAdapter({
      queryOneRows: [null],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createSourceProfile('tenant_a', {
        sourceType: 'csv',
        profileKey: 'workday_csv',
        displayName: 'Workday CSV',
        schema: {
          sourceType: 'csv',
          columns: [
            {
              stableColumnId: 'csv.notes.1',
              headerName: 'Notes',
              description: 'x'.repeat(4097),
            },
          ],
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('deletes source profiles and their versions', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ id: 'source_profile_1' }],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const deleted = await repository.deleteSourceProfile('tenant_a', 'source_profile_1');

    expect(deleted).toEqual({ id: 'source_profile_1', deleted: true });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('DELETE FROM mapping_profile_versions'),
      expect.stringContaining('DELETE FROM mapping_profiles'),
    ]);
    expect(adapter.executes[0].params).toEqual(['tenant_a', 'source_profile_1']);
    expect(adapter.executes[1].params).toEqual(['tenant_a', 'source_profile_1']);
  });

  it('rejects deleting missing source profiles', async () => {
    const adapter = createAdapter({
      queryOneRows: [null],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(repository.deleteSourceProfile('tenant_a', 'missing')).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    });
    expect(adapter.executes).toHaveLength(0);
  });
});

describe('IdentityMappingControlPlaneRepository destination profiles', () => {
  it('selects the newest created destination version when lifecycle timestamps tie', async () => {
    const adapter = createAdapter({ queryRows: [] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await repository.listDestinationProfiles('tenant_a');

    expect(adapter.queries[0]?.sql).toContain(
      'ORDER BY latest.updated_at DESC, latest.created_at DESC, latest.id DESC'
    );
  });

  it('creates OIDC attribute registries and validates destination profile release contracts', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'attribute_group_library',
          tenant_id: 'tenant_a',
          owner_scope_type: 'tenant',
          owner_scope_id: null,
          protocol: 'oidc',
          group_type: 'scope',
          group_key: 'library',
          display_name: 'Library',
          description: null,
          field_keys_json: '["library_card"]',
          lifecycle_state: 'active',
          created_at: 1000,
          updated_at: 1000,
        },
      ],
      queryOneRows: [
        null,
        {
          tenant_id: 'tenant_a',
          validation_summary_json: '{"errorCount":0}',
          warning_summary_json: '{"blockingWarningCount":1,"confirmedBlockingWarningCount":1}',
          release_impact_json: '{"claimCount":2}',
          lifecycle_state: 'draft',
        },
        {
          tenant_id: 'tenant_a',
          lifecycle_state: 'reviewed',
          destination_type: 'oidc',
          owner_scope_type: 'tenant',
          owner_scope_id: null,
          schema_json: JSON.stringify({
            destinationType: 'oidc',
            claims: [
              {
                claimName: 'sub',
                required: true,
                surfaces: ['id_token', 'userinfo'],
              },
              {
                claimName: 'library_card',
                classification: 'pii',
                surfaces: ['userinfo'],
                requiredScopes: ['library'],
              },
            ],
          }),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await repository.createAttributeGroup('tenant_a', {
      protocol: 'oidc',
      groupType: 'scope',
      groupKey: 'library',
      displayName: 'Library',
      fieldKeys: ['library_card'],
    });
    await repository.createAttributeField('tenant_a', {
      protocol: 'oidc',
      fieldKey: 'library_card',
      displayName: 'Library card',
      classification: 'pii',
      surfaces: ['userinfo'],
    });
    const created = await repository.createDestinationProfile('tenant_a', {
      destinationType: 'oidc',
      profileKey: 'library_oidc',
      displayName: 'Library OIDC',
      schema: {
        destinationType: 'oidc',
        subjectContract: { required: true, strategySource: 'tenant_default_with_client_override' },
        claimsParameter: {
          userinfo: {
            library_card: { essential: true },
          },
          acr_values: ['urn:authrim:loa:2'],
        },
        claims: [
          {
            claimName: 'sub',
            required: true,
            valueType: 'string',
            classification: 'internal',
            surfaces: ['id_token', 'userinfo'],
          },
          {
            claimName: 'library_card',
            required: false,
            valueType: 'string',
            classification: 'pii',
            surfaces: ['userinfo'],
            requiredScopes: ['library'],
          },
        ],
      },
      warningSummary: {
        blockingWarningCount: 1,
        confirmedBlockingWarningCount: 1,
      },
    });

    await repository.reviewDestinationProfileVersion('tenant_a', created.id, created.version.id);
    await repository.activateDestinationProfileVersion('tenant_a', created.id, created.version.id);

    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO schema_catalogs'),
      expect.stringContaining('INSERT INTO schema_catalog_versions'),
      expect.stringContaining('INSERT INTO mapping_profiles'),
      expect.stringContaining('INSERT INTO mapping_profile_versions'),
      expect.stringContaining('UPDATE mapping_profile_versions'),
      expect.stringContaining('UPDATE mapping_profile_versions'),
      expect.stringContaining('UPDATE mapping_profile_versions'),
      expect.stringContaining('UPDATE mapping_profiles'),
    ]);
    expect(adapter.batches).toHaveLength(1);
    expect(adapter.batches[0]).toHaveLength(3);
    expect(created.version.releaseImpact).toMatchObject({
      destinationType: 'oidc',
      claimCount: 2,
      claimsParameterClaimCount: 1,
      essentialClaimCount: 1,
      requiredClaimCount: 1,
      piiClaimCount: 1,
    });
  });

  describe('OIDC destination profile scopes on standard claims', () => {
    const create = (claims: Array<Record<string, unknown>>) =>
      new IdentityMappingControlPlaneRepository(
        createAdapter({}),
        () => 1000
      ).createDestinationProfile('tenant_a', {
        destinationType: 'oidc',
        profileKey: 'standard_scopes',
        displayName: 'Standard scopes',
        schema: {
          destinationType: 'oidc',
          claims: [
            {
              claimName: 'sub',
              required: true,
              classification: 'internal',
              surfaces: ['id_token', 'userinfo'],
            },
            ...claims,
          ],
        },
      });

    it('accepts openid as the scope that releases a standard claim on every request', async () => {
      const created = await create([
        {
          claimName: 'email',
          classification: 'pii',
          surfaces: ['id_token', 'userinfo'],
          requiredScopes: ['openid'],
        },
      ]);
      expect(created.version.validationSummary).toMatchObject({
        errorCount: 0,
        warnings: ['email is released on every OIDC request (scope openid)'],
      });
    });

    it('does not warn that a standard claim without a listed scope is unscoped', async () => {
      const created = await create([
        { claimName: 'locale', classification: 'internal', surfaces: ['userinfo'] },
      ]);
      expect(created.version.validationSummary).toMatchObject({ errorCount: 0, warnings: [] });
    });

    it('judges eduperson_assurance by the eduperson_assurance scope that releases it', async () => {
      const claim = { claimName: 'eduperson_assurance', classification: 'internal' };
      const surfaces = ['id_token', 'userinfo'];
      for (const requiredScopes of [undefined, ['eduperson_assurance']]) {
        const created = await create([
          { ...claim, surfaces, ...(requiredScopes && { requiredScopes }) },
        ]);
        expect(created.version.validationSummary).toMatchObject({ errorCount: 0, warnings: [] });
      }
      const other = await create([{ ...claim, surfaces, requiredScopes: ['profile'] }]);
      expect(other.version.validationSummary).toMatchObject({
        warnings: ['eduperson_assurance is not covered by its configured scopes'],
      });
    });

    it('still warns when a standard claim lists a scope that does not release it', async () => {
      const created = await create([
        {
          claimName: 'email',
          classification: 'pii',
          surfaces: ['userinfo'],
          requiredScopes: ['profile'],
        },
      ]);
      expect(created.version.validationSummary).toMatchObject({
        warnings: ['email is not covered by its configured scopes'],
      });
    });
  });

  it('rejects OIDC destination profiles without sub', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createDestinationProfile('tenant_a', {
        destinationType: 'oidc',
        profileKey: 'bad_oidc',
        displayName: 'Bad OIDC',
        schema: {
          destinationType: 'oidc',
          claims: [
            {
              claimName: 'email',
              classification: 'pii',
              surfaces: ['userinfo'],
              requiredScopes: ['email'],
            },
          ],
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
  });

  it('rejects activation when a stored OIDC profile releases PII without a scope', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          tenant_id: 'tenant_a',
          lifecycle_state: 'reviewed',
          destination_type: 'oidc',
          owner_scope_type: 'tenant',
          owner_scope_id: null,
          schema_json: JSON.stringify({
            destinationType: 'oidc',
            claims: [
              {
                claimName: 'sub',
                required: true,
                surfaces: ['id_token', 'userinfo'],
              },
              {
                claimName: 'email',
                classification: 'pii',
                surfaces: ['userinfo'],
                requiredScopes: [],
              },
            ],
          }),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.activateDestinationProfileVersion('tenant_a', 'profile_1', 'version_1')
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: stringContaining('email must require at least one scope'),
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects activating a second Resource Server profile for the same client', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          tenant_id: 'tenant_a',
          lifecycle_state: 'reviewed',
          destination_type: 'resource_server',
          owner_scope_type: 'client',
          owner_scope_id: 'payments-api',
          schema_json: JSON.stringify({
            destinationType: 'resource_server',
            claims: [{ claimName: 'active', required: true }],
          }),
        },
        { id: 'profile_already_active' },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.activateDestinationProfileVersion('tenant_a', 'profile_2', 'version_2')
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
      message: stringContaining('already owns this client'),
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects an OIDC destination profile that makes sub optional', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createDestinationProfile('tenant_a', {
        destinationType: 'oidc',
        profileKey: 'optional_sub',
        displayName: 'Optional subject',
        schema: {
          destinationType: 'oidc',
          claims: [
            {
              claimName: 'sub',
              required: false,
              classification: 'internal',
              surfaces: ['id_token'],
              requiredScopes: ['openid'],
            },
          ],
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
  });

  it('rejects invalid destination field value constraints', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createDestinationProfile('tenant_a', {
        destinationType: 'oidc',
        profileKey: 'bad_value_constraints',
        displayName: 'Bad value constraints',
        schema: {
          destinationType: 'oidc',
          claims: [
            {
              claimName: 'sub',
              classification: 'internal',
              surfaces: ['id_token'],
              requiredScopes: ['openid'],
              allowedValues: ['active'],
              valueMultiplicity: 'many',
              nullable: false,
            },
          ],
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
  });

  it('rejects OIDC claims parameter entries that are not defined by the destination profile', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createDestinationProfile('tenant_a', {
        destinationType: 'oidc',
        profileKey: 'bad_claims_parameter',
        displayName: 'Bad claims parameter',
        schema: {
          destinationType: 'oidc',
          claimsParameter: {
            userinfo: {
              unknown_claim: { essential: true },
            },
          },
          claims: [
            {
              claimName: 'sub',
              classification: 'internal',
              surfaces: ['id_token'],
              requiredScopes: ['openid'],
            },
          ],
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
  });

  it('rejects oversized destination profile schema JSON before validation and hashing', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createDestinationProfile('tenant_a', {
        destinationType: 'csv',
        profileKey: 'oversized_export',
        displayName: 'Oversized export',
        schema: {
          destinationType: 'csv',
          columns: [
            {
              columnName: 'notes',
              label: 'Notes',
              order: 1,
              valueType: 'string',
              classification: 'internal',
              description: 'x'.repeat(4097),
            },
          ],
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('creates CSV destination profile versions with formatter and null handling policy', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const created = await repository.createDestinationProfile('tenant_a', {
      destinationType: 'csv',
      profileKey: 'weekly_export',
      displayName: 'Weekly export',
      schema: {
        destinationType: 'csv',
        defaults: {
          encoding: 'utf-8-bom',
          includeHeader: true,
          nullHandling: 'empty',
          requiredMissingPolicy: 'review',
        },
        columns: [
          {
            columnName: 'email',
            label: 'Email',
            order: 1,
            valueType: 'email',
            classification: 'pii',
            required: true,
            formatter: { operation: 'lower' },
            nullHandling: 'empty',
            requiredMissingPolicy: 'review',
            exportPolicy: { legalBasis: 'consent', purpose: 'library_export' },
          },
        ],
      },
      warningSummary: {
        blockingWarningCount: 0,
      },
    });

    expect(created.version.releaseImpact).toMatchObject({
      destinationType: 'csv',
      columnCount: 1,
      piiColumnCount: 1,
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO mapping_profiles'),
      expect.stringContaining('INSERT INTO mapping_profile_versions'),
    ]);
  });

  it('creates SAML destination profile versions with NameID and attributes', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const created = await repository.createDestinationProfile('tenant_a', {
      destinationType: 'saml',
      profileKey: 'standard_saml',
      displayName: 'Standard SAML',
      schema: {
        destinationType: 'saml',
        nameId: {
          format: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
          source: 'subject_identifier',
        },
        attributes: [
          {
            name: 'urn:oid:0.9.2342.19200300.100.1.3',
            label: 'Email',
            valueType: 'email',
            classification: 'pii',
            releasePolicy: { legalBasis: 'consent', purpose: 'attribute_release' },
          },
        ],
      },
      warningSummary: {
        blockingWarningCount: 0,
      },
    });

    expect(created.destinationType).toBe('saml');
    expect(created.version.releaseImpact).toMatchObject({
      destinationType: 'saml',
      attributeCount: 1,
      piiAttributeCount: 1,
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO mapping_profiles'),
      expect.stringContaining('INSERT INTO mapping_profile_versions'),
    ]);
  });

  it('requires a client-owned Resource Server profile and scoped sensitive claims', async () => {
    const repository = new IdentityMappingControlPlaneRepository(createAdapter({}), () => 1000);

    await expect(
      repository.createDestinationProfile('tenant_a', {
        destinationType: 'resource_server',
        profileKey: 'payments_introspection',
        displayName: 'Payments Introspection',
        ownerScopeType: 'tenant',
        schema: {
          destinationType: 'resource_server',
          claims: [{ claimName: 'active', required: true }],
        },
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    await expect(
      repository.createDestinationProfile('tenant_a', {
        destinationType: 'resource_server',
        profileKey: 'payments_introspection',
        displayName: 'Payments Introspection',
        ownerScopeType: 'client',
        ownerScopeId: 'payments-api',
        schema: {
          destinationType: 'resource_server',
          claims: [
            { claimName: 'active', required: true },
            { claimName: 'employee_number', classification: 'pii' },
          ],
        },
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    const adapter = createAdapter({});
    const validRepository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    const created = await validRepository.createDestinationProfile('tenant_a', {
      destinationType: 'resource_server',
      profileKey: 'payments_introspection',
      displayName: 'Payments Introspection',
      ownerScopeType: 'client',
      ownerScopeId: 'payments-api',
      schema: {
        destinationType: 'resource_server',
        claims: [
          { claimName: 'active', required: true },
          {
            claimName: 'employee_number',
            classification: 'pii',
            requiredScopes: ['employee'],
          },
        ],
      },
    });

    expect(created).toMatchObject({
      destinationType: 'resource_server',
      ownerScopeType: 'client',
      ownerScopeId: 'payments-api',
      version: {
        releaseImpact: {
          destinationType: 'resource_server',
          claimCount: 2,
          piiClaimCount: 1,
        },
      },
    });
  });

  it('rejects required flags on SAML Destination Profile attributes', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createDestinationProfile('tenant_a', {
        destinationType: 'saml',
        profileKey: 'invalid_required_saml',
        displayName: 'Invalid required SAML',
        schema: {
          destinationType: 'saml',
          nameId: {
            format: 'urn:oasis:names:tc:SAML:2.0:nameid-format:persistent',
            source: 'subject_identifier',
          },
          attributes: [{ name: 'mail', required: true }],
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects duplicate destination profile keys before hitting database constraints', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ id: 'existing_destination_profile' }],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createDestinationProfile('tenant_a', {
        destinationType: 'csv',
        profileKey: 'weekly_export',
        displayName: 'Weekly export',
        schema: {
          destinationType: 'csv',
          columns: [
            {
              columnName: 'email',
              label: 'Email',
              order: 1,
              valueType: 'email',
              classification: 'pii',
            },
          ],
        },
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('updates destination profiles by adding a new draft version', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'destination_profile_1',
          tenant_id: 'tenant_a',
          destination_type: 'csv',
          profile_key: 'weekly_export',
          display_name: 'Weekly export',
          owner_scope_type: 'tenant',
          owner_scope_id: null,
          base_profile_id: null,
          lifecycle_state: 'draft',
          active_version_id: null,
        },
        null,
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const updated = await repository.updateDestinationProfile('tenant_a', 'destination_profile_1', {
      destinationType: 'csv',
      profileKey: 'weekly_export_v2',
      displayName: 'Weekly export v2',
      versionLabel: 'v2',
      schema: {
        destinationType: 'csv',
        columns: [
          {
            columnName: 'email',
            label: 'Email',
            order: 1,
            valueType: 'email',
            classification: 'pii',
          },
        ],
      },
      warningSummary: {
        blockingWarningCount: 0,
      },
    });

    expect(updated).toMatchObject({
      id: 'destination_profile_1',
      profileKey: 'weekly_export_v2',
      displayName: 'Weekly export v2',
      lifecycleState: 'draft',
      version: {
        versionLabel: 'v2',
        lifecycleState: 'draft',
        releaseImpact: {
          destinationType: 'csv',
          columnCount: 1,
          piiColumnCount: 1,
        },
      },
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('UPDATE mapping_profiles'),
      expect.stringContaining('INSERT INTO mapping_profile_versions'),
    ]);
    expect(adapter.executes[0].params).toEqual([
      'tenant_a',
      'csv',
      'weekly_export_v2',
      'Weekly export v2',
      'tenant',
      null,
      null,
      'draft',
      1000,
      'tenant_a',
      'destination_profile_1',
      'draft',
      '',
    ]);
  });

  it('rejects moving destination profiles across tenant storage scopes', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'destination_profile_1',
          tenant_id: 'tenant_a',
          destination_type: 'csv',
          profile_key: 'weekly_export',
          display_name: 'Weekly export',
          owner_scope_type: 'tenant',
          owner_scope_id: null,
          base_profile_id: null,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.updateDestinationProfile(
        'tenant_a',
        'destination_profile_1',
        {
          ownerScopeType: 'platform',
          destinationType: 'csv',
          schema: {
            destinationType: 'csv',
            columns: [{ columnName: 'email', label: 'Email', order: 1 }],
          },
        },
        true
      )
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('deletes destination profiles and their versions', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ id: 'destination_profile_1', tenant_id: 'tenant_a' }],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const deleted = await repository.deleteDestinationProfile('tenant_a', 'destination_profile_1');

    expect(deleted).toEqual({ id: 'destination_profile_1', deleted: true });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('DELETE FROM mapping_profile_versions'),
      expect.stringContaining('DELETE FROM mapping_profiles'),
    ]);
    expect(adapter.executes[0].params).toEqual(['tenant_a', 'destination_profile_1']);
    expect(adapter.executes[1].params).toEqual(['tenant_a', 'destination_profile_1']);
  });

  it('can delete platform destination profiles when platform scope is allowed', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ id: 'platform_destination_profile_1', tenant_id: 'platform' }],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await repository.deleteDestinationProfile('tenant_a', 'platform_destination_profile_1', true);

    expect(adapter.executes[0].params).toEqual(['platform', 'platform_destination_profile_1']);
    expect(adapter.executes[1].params).toEqual(['platform', 'platform_destination_profile_1']);
  });

  it('rejects deleting missing destination profiles', async () => {
    const adapter = createAdapter({
      queryOneRows: [null],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(repository.deleteDestinationProfile('tenant_a', 'missing')).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    });
    expect(adapter.executes).toHaveLength(0);
  });
});

describe('IdentityMappingControlPlaneRepository policy activation', () => {
  const sensitiveCatalogRow = {
    id: 'schema_email',
    field_key: 'email',
    active_field_key: 'email',
    display_label: 'Email',
    field_type: 'string',
    cardinality: 'single',
    is_pii: 1,
    is_required: 0,
    validation_rules: '{}',
    description: 'Email address',
    display_order: 10,
    ui_group_key: 'profile',
    ui_group_label: 'Profile',
    ui_group_order: 10,
    ui_field_order: 10,
    examples_json: '[]',
    schema_version: 1,
  };

  it('lists policy versions with latest compiled snapshot for operations UI', async () => {
    const adapter = createAdapter({
      queryRowSets: [
        [
          {
            id: 'policy_version_1',
            tenant_id: 'tenant_a',
            field_mapping_set_id: 'policy_1',
            version_label: 'draft-1',
            lifecycle_state: 'draft',
            field_mapping_hash: 'field_mapping_hash_1',
            compatibility_range: '^1',
            author_id: null,
            published_at: null,
            created_at: 1000,
            updated_at: 1000,
            compiled_snapshots_json: JSON.stringify([
              {
                id: 'snapshot_1',
                catalog_version_id: 'catalog_version_1',
                snapshot_hash: 'snapshot_hash_1',
                lifecycle_state: 'draft',
                compiled_at: 1100,
              },
            ]),
            authoring_graph_json: JSON.stringify({
              rules: [
                {
                  id: 'rule_1',
                  rule_key: 'email-source',
                  rule_kind: 'source_mapping',
                  action: 'map',
                  priority: 0,
                  scope_json: JSON.stringify({ tenant: 'tenant_a' }),
                  condition_json: JSON.stringify({ when: 'present' }),
                  metadata_json: JSON.stringify({ source: 'test' }),
                  output_edge_id: 'edge_1',
                  output_step_id: null,
                  target_ref_json: JSON.stringify({ nodeId: 'canonical-email' }),
                  edges: [
                    {
                      id: 'edge_1',
                      source_ref_json: JSON.stringify({
                        profileId: 'source-profile-source_profile_workforce',
                      }),
                      target_ref_json: JSON.stringify({ nodeId: 'canonical-email' }),
                      edge_kind: 'direct',
                      display_order: 0,
                    },
                  ],
                  steps: [],
                  validation_rules: [
                    {
                      id: 'validation_1',
                      rule_id: 'rule_1',
                      target_ref_json: JSON.stringify({ nodeId: 'canonical-email' }),
                      validation_kind: 'required',
                      severity: 'error',
                      parameters_json: JSON.stringify({ allowEmpty: false }),
                    },
                  ],
                },
                {
                  id: 'rule_2',
                  rule_key: 'email-destination',
                  rule_kind: 'destination_release',
                  action: 'map',
                  priority: 0,
                  scope_json: '{}',
                  condition_json: '{}',
                  metadata_json: JSON.stringify({ source: 'test' }),
                  output_edge_id: null,
                  output_step_id: 'transform_1',
                  target_ref_json: JSON.stringify({
                    profileId: 'destination-profile-destination_profile_oidc',
                  }),
                  edges: [
                    {
                      id: 'edge_2',
                      source_ref_json: JSON.stringify({ nodeId: 'canonical-email' }),
                      target_ref_json: JSON.stringify({
                        profileId: 'destination-profile-destination_profile_oidc',
                      }),
                      edge_kind: 'transform_input',
                      display_order: 0,
                    },
                  ],
                  steps: [
                    {
                      id: 'transform_1',
                      step_order: 0,
                      operation: 'trim',
                      parameters_json: JSON.stringify({}),
                      inputs: [
                        {
                          position: 0,
                          edge_id: 'edge_2',
                          input_step_id: null,
                          name: null,
                        },
                      ],
                    },
                  ],
                  validation_rules: [],
                },
              ],
            }),
            policies_json: JSON.stringify({
              release_rules: [
                {
                  id: 'release_1',
                  destination_type: 'oidc',
                  destination_id: 'destination-profile-destination_profile_oidc',
                  source_ref_json: JSON.stringify({ nodeId: 'canonical-email' }),
                  release_action: 'allow',
                  legal_basis: 'consent',
                  purpose: 'authentication',
                  condition_json: JSON.stringify({ scope: 'email' }),
                  priority: 5,
                },
              ],
              conflict_rules: [
                {
                  id: 'conflict_1',
                  target_ref_json: JSON.stringify({ nodeId: 'canonical-email' }),
                  conflict_strategy: 'prefer_verified',
                  source_priority_json: JSON.stringify(['scim', 'oidc']),
                  condition_json: JSON.stringify({ when: 'different' }),
                },
              ],
            }),
          },
        ],
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const versions = await repository.listFieldMappingVersions('tenant_a', 'policy_1');

    expect(adapter.queries[0]).toMatchObject({ params: ['tenant_a', 'policy_1'] });
    expect(versions).toEqual([
      expect.objectContaining({
        id: 'policy_version_1',
        fieldMappingSetId: 'policy_1',
        versionLabel: 'draft-1',
        directions: { source: true, destination: true },
        sourceProfileIds: ['source_profile_workforce'],
        destinationProfileIds: ['destination_profile_oidc'],
        rules: [
          expect.objectContaining({
            id: 'rule_1',
            ruleKind: 'source_mapping',
            scope: { tenant: 'tenant_a' },
            condition: { when: 'present' },
            edges: [
              expect.objectContaining({
                id: 'edge_1',
                sourceRef: { profileId: 'source-profile-source_profile_workforce' },
                targetRef: { nodeId: 'canonical-email' },
              }),
            ],
            transforms: [],
            validationRules: [
              expect.objectContaining({
                id: 'validation_1',
                validationKind: 'required',
                severity: 'error',
                parameters: { allowEmpty: false },
              }),
            ],
          }),
          expect.objectContaining({
            id: 'rule_2',
            ruleKind: 'destination_release',
            edges: [
              expect.objectContaining({
                id: 'edge_2',
                edgeKind: 'transform_input',
              }),
            ],
            transforms: [
              expect.objectContaining({
                id: 'transform_1',
                operation: 'trim',
                parameters: {},
              }),
            ],
          }),
        ],
        releaseRules: [
          expect.objectContaining({
            id: 'release_1',
            destinationType: 'oidc',
            destinationId: 'destination-profile-destination_profile_oidc',
            releaseAction: 'allow',
            condition: { scope: 'email' },
          }),
        ],
        conflictRules: [
          expect.objectContaining({
            id: 'conflict_1',
            conflictStrategy: 'prefer_verified',
            sourcePriority: ['scim', 'oidc'],
            condition: { when: 'different' },
          }),
        ],
        latestSnapshot: objectContaining({
          id: 'snapshot_1',
          catalogVersionId: 'catalog_version_1',
          lifecycleState: 'draft',
        }),
      }),
    ]);
  });

  it('compiles a load-time verified snapshot with dependency graph hash', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          version_label: 'v1',
          lifecycle_state: 'published',
          field_mapping_hash: 'field_mapping_hash_1',
          compatibility_range: '^1',
        },
        {
          id: 'catalog_version_1',
          tenant_id: 'tenant_a',
          catalog_id: 'catalog_1',
          version_label: 'v1',
          bundle_hash: 'catalog_hash_1',
          compatibility_range: '^1',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const result = await repository.compileFieldMappingVersion(
      'tenant_a',
      'policy_1',
      'policy_version_1',
      {
        catalogVersionId: 'catalog_version_1',
      }
    );

    expect(result.snapshotHash).toMatch(/^[a-f0-9]{64}$/);
    expect(result.snapshotHash).not.toBe('field_mapping_hash_1');
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('UPDATE field_mapping_versions'),
    ]);
    const compiledSnapshots = JSON.parse(String(adapter.executes[0].params[1])) as Array<{
      metadata_json: string;
    }>;
    const snapshotMetadata = String(compiledSnapshots[0]?.metadata_json);
    expect(snapshotMetadata).toContain('"loadTimeHashVerified":true');
    expect(snapshotMetadata).toContain('"snapshotPinState":"compiled"');
    expect(snapshotMetadata).toContain('"dependencyGraphId"');
  });

  it('compiles against the configured canonical catalog without a stored catalog version', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          version_label: 'v1',
          lifecycle_state: 'published',
          field_mapping_hash: 'field_mapping_hash_1',
          compatibility_range: null,
        },
        null,
      ],
    });
    const coreAdapter = createAdapter({
      queryRows: [
        {
          id: 'schema_name',
          field_key: 'name',
          active_field_key: 'name',
          display_label: 'Full Name',
          field_type: 'string',
          is_pii: 1,
          is_required: 0,
          validation_rules: '{}',
          description: 'Full name',
          display_order: 10,
          ui_group_key: 'profile',
          ui_group_label: 'Profile',
          ui_group_order: 10,
          ui_field_order: 10,
          examples_json: '["Ada Lovelace"]',
          schema_version: 1,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000, coreAdapter);

    const result = await repository.compileFieldMappingVersion(
      'tenant_a',
      'policy_1',
      'policy_version_1',
      {
        catalogVersionId: 'system_default_canonical_catalog_schema_v1',
      }
    );

    expect(result.catalogVersionId).toBe('system_default_canonical_catalog_schema_v1');
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('UPDATE field_mapping_versions'),
    ]);
    expect(String(adapter.executes[0].params[2])).toBe(
      'system_default_canonical_catalog_schema_v1'
    );
  });

  it('blocks activation when another holder has an unexpired lease', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          version_label: 'v1',
          lifecycle_state: 'published',
          field_mapping_hash: 'field_mapping_hash_1',
        },
        {
          id: 'snapshot_1',
          tenant_id: 'tenant_a',
          field_mapping_version_id: 'policy_version_1',
          catalog_version_id: 'catalog_version_1',
          snapshot_hash: 'snapshot_hash_1',
          lifecycle_state: 'draft',
        },
        {
          authoring_graph_json: JSON.stringify({ rules: [] }),
        },
        {
          holder_id: 'other-holder',
          expires_at: 2000,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.activateFieldMappingVersion('tenant_a', 'policy_1', 'policy_version_1', {
        snapshotId: 'snapshot_1',
        activationScope: { kind: 'tenant', id: 'tenant_a' },
        holderId: 'current-holder',
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects activation when a PII source is downgraded to an unscoped internal claim', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          version_label: 'v1',
          lifecycle_state: 'published',
          field_mapping_hash: 'field_mapping_hash_1',
        },
        {
          id: 'snapshot_1',
          tenant_id: 'tenant_a',
          field_mapping_version_id: 'policy_version_1',
          catalog_version_id: 'system_default_canonical_catalog_schema_v1',
          snapshot_hash: 'snapshot_hash_1',
          lifecycle_state: 'draft',
        },
        {
          authoring_graph_json: JSON.stringify({
            rules: [
              {
                id: 'rule_1',
                rule_key: 'release-email',
                rule_kind: 'destination_release',
                action: 'map',
                edges: [
                  {
                    id: 'edge_1',
                    source_ref_json: JSON.stringify({
                      side: 'source',
                      namespace: 'authrim.profile',
                      path: 'email',
                      catalogEntryId: 'field.canonical.email',
                    }),
                    target_ref_json: JSON.stringify({
                      side: 'destination',
                      namespace: 'oidc.claim',
                      path: 'email',
                      profileId: 'destination-profile-profile_oidc',
                    }),
                    edge_kind: 'direct',
                    display_order: 0,
                  },
                ],
              },
            ],
          }),
        },
      ],
      queryRowSets: [
        [
          {
            id: 'profile_oidc',
            tenant_id: 'tenant_a',
            destination_type: 'oidc',
            lifecycle_state: 'active',
            schema_json: JSON.stringify({
              destinationType: 'oidc',
              claims: [{ claimName: 'email', classification: 'internal', requiredScopes: [] }],
            }),
          },
        ],
      ],
    });
    const coreAdapter = createAdapter({ queryRows: [sensitiveCatalogRow] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000, coreAdapter);

    await expect(
      repository.activateFieldMappingVersion('tenant_a', 'policy_1', 'policy_version_1', {
        snapshotId: 'snapshot_1',
        activationScope: { kind: 'tenant', id: 'tenant_a' },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: stringContaining('cannot lower classification'),
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('allows activation when a PII source remains PII and requires a scope', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          version_label: 'v1',
          lifecycle_state: 'published',
          field_mapping_hash: 'field_mapping_hash_1',
        },
        {
          id: 'snapshot_1',
          tenant_id: 'tenant_a',
          field_mapping_version_id: 'policy_version_1',
          catalog_version_id: 'system_default_canonical_catalog_schema_v1',
          snapshot_hash: 'snapshot_hash_1',
          lifecycle_state: 'draft',
        },
        {
          authoring_graph_json: JSON.stringify({
            rules: [
              {
                id: 'rule_1',
                rule_key: 'release-email',
                rule_kind: 'destination_release',
                action: 'map',
                edges: [
                  {
                    id: 'edge_1',
                    source_ref_json: JSON.stringify({
                      side: 'source',
                      namespace: 'authrim.profile',
                      path: 'email',
                      catalogEntryId: 'field.canonical.email',
                    }),
                    target_ref_json: JSON.stringify({
                      side: 'destination',
                      namespace: 'oidc.claim',
                      path: 'email',
                      profileId: 'destination-profile-profile_oidc',
                    }),
                    edge_kind: 'direct',
                    display_order: 0,
                  },
                ],
              },
            ],
          }),
        },
        null,
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          lifecycle_state: 'active',
          revision: 1,
          activations_json: '[]',
        },
      ],
      queryRowSets: [
        [
          {
            id: 'profile_oidc',
            tenant_id: 'tenant_a',
            destination_type: 'oidc',
            lifecycle_state: 'active',
            schema_json: JSON.stringify({
              destinationType: 'oidc',
              claims: [{ claimName: 'email', classification: 'pii', requiredScopes: ['email'] }],
            }),
          },
        ],
        [
          {
            id: 'policy_version_old',
            tenant_id: 'tenant_a',
            field_mapping_set_id: 'policy_1',
            lifecycle_state: 'active',
            compiled_snapshot_state: 'active',
            compiled_snapshots_json: JSON.stringify([
              {
                id: 'snapshot_old',
                catalog_version_id: 'system_default_canonical_catalog_schema_v1',
                snapshot_hash: 'snapshot_hash_old',
                lifecycle_state: 'active',
                compiled_at: 500,
                activated_at: 600,
              },
            ]),
          },
        ],
      ],
    });
    const coreAdapter = createAdapter({ queryRows: [sensitiveCatalogRow] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000, coreAdapter);

    await expect(
      repository.activateFieldMappingVersion('tenant_a', 'policy_1', 'policy_version_1', {
        snapshotId: 'snapshot_1',
        activationScope: { kind: 'tenant', id: 'tenant_a' },
      })
    ).resolves.toMatchObject({ lifecycleState: 'active' });
    expect(
      adapter.executes.some(
        (item) =>
          item.sql.includes('UPDATE field_mapping_versions') &&
          item.sql.includes('active_snapshot_id = NULL') &&
          String(item.params[1]).includes('"lifecycle_state":"retired"') &&
          item.params[5] === 'policy_version_old'
      )
    ).toBe(true);
    expect(
      adapter.executes.some(
        (item) =>
          item.sql.includes('UPDATE field_mapping_versions') &&
          item.params[0] === 'active' &&
          item.params[8] === 'policy_version_1'
      )
    ).toBe(true);
  });

  it('allows activation for a built-in system identity source absent from the custom claim catalog', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          version_label: 'v1',
          lifecycle_state: 'published',
          field_mapping_hash: 'field_mapping_hash_1',
        },
        {
          id: 'snapshot_1',
          tenant_id: 'tenant_a',
          field_mapping_version_id: 'policy_version_1',
          catalog_version_id: 'system_default_canonical_catalog_schema_v1',
          snapshot_hash: 'snapshot_hash_1',
          lifecycle_state: 'draft',
        },
        null,
      ],
      queryRowSets: [
        [
          {
            source_ref_json: JSON.stringify({
              side: 'source',
              namespace: 'authrim.profile',
              path: 'account_id',
              catalogEntryId: 'system.identity.account_uuid',
            }),
            target_ref_json: JSON.stringify({
              side: 'destination',
              namespace: 'saml.attribute',
              path: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.10',
              profileId: 'destination-profile-profile_saml',
            }),
          },
        ],
      ],
    });
    const coreAdapter = createAdapter({ queryRows: [sensitiveCatalogRow] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000, coreAdapter);

    await expect(
      repository.activateFieldMappingVersion('tenant_a', 'policy_1', 'policy_version_1', {
        snapshotId: 'snapshot_1',
        activationScope: { kind: 'tenant' },
      })
    ).resolves.toMatchObject({ lifecycleState: 'active' });
  });

  it('still rejects an unknown tenant claim absent from the compiled catalog', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          version_label: 'v1',
          lifecycle_state: 'published',
          field_mapping_hash: 'field_mapping_hash_1',
        },
        {
          id: 'snapshot_1',
          tenant_id: 'tenant_a',
          field_mapping_version_id: 'policy_version_1',
          catalog_version_id: 'system_default_canonical_catalog_schema_v1',
          snapshot_hash: 'snapshot_hash_1',
          lifecycle_state: 'draft',
        },
        {
          authoring_graph_json: JSON.stringify({
            rules: [
              {
                id: 'rule_1',
                rule_key: 'release-unknown',
                rule_kind: 'destination_release',
                action: 'map',
                edges: [
                  {
                    id: 'edge_1',
                    source_ref_json: JSON.stringify({
                      side: 'source',
                      namespace: 'authrim.profile',
                      path: 'unknown_claim',
                      catalogEntryId: 'field.canonical.unknown_claim',
                    }),
                    target_ref_json: JSON.stringify({
                      side: 'destination',
                      namespace: 'saml.attribute',
                      path: 'urn:example:unknown',
                      profileId: 'destination-profile-profile_saml',
                    }),
                    edge_kind: 'direct',
                    display_order: 0,
                  },
                ],
              },
            ],
          }),
        },
      ],
    });
    const coreAdapter = createAdapter({ queryRows: [sensitiveCatalogRow] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000, coreAdapter);

    await expect(
      repository.activateFieldMappingVersion('tenant_a', 'policy_1', 'policy_version_1', {
        snapshotId: 'snapshot_1',
        activationScope: { kind: 'tenant' },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: stringContaining('mapping source field is missing from compiled catalog'),
    });
    expect(adapter.executes).toHaveLength(0);
  });

  function activationFixture(input: {
    catalogVersionId: string;
    sourceRef: Record<string, unknown>;
    extraSourceRefs?: Record<string, unknown>[];
    /** Also hold a rule that brings a source profile's field in (no destination profile). */
    inputRules?: boolean;
    destinationType: 'saml' | 'oidc';
    claim: Record<string, unknown>;
    storedCatalogRows?: Record<string, unknown>[];
  }) {
    const profileRow = {
      id: 'profile_target',
      tenant_id: 'tenant_a',
      destination_type: input.destinationType,
      lifecycle_state: 'active',
      schema_json: JSON.stringify(
        input.destinationType === 'saml'
          ? { destinationType: 'saml', attributes: [input.claim] }
          : { destinationType: 'oidc', claims: [input.claim] }
      ),
    };
    const edges = [
      ...(input.inputRules
        ? [
            {
              id: 'edge_input_1',
              source_ref_json: JSON.stringify({
                side: 'source',
                namespace: 'scim.attribute',
                path: 'userName',
                // Another field's id: not a conflict with the release edges, which it is not part of.
                catalogEntryId: 'field.canonical.vault',
              }),
              target_ref_json: JSON.stringify({
                side: 'destination',
                namespace: 'authrim.profile',
                path: 'preferred_username',
              }),
              edge_kind: 'direct' as const,
              display_order: 0,
            },
          ]
        : []),
      ...[input.sourceRef, ...(input.extraSourceRefs ?? [])].map((sourceRef, index) => ({
        id: `edge_release_${index + 1}`,
        source_ref_json: JSON.stringify({ side: 'source', ...sourceRef }),
        target_ref_json: JSON.stringify({
          side: 'destination',
          namespace: input.destinationType === 'saml' ? 'saml.attribute' : 'oidc.claim',
          path: 'target',
          profileId: 'destination-profile-profile_target',
        }),
        edge_kind: 'direct' as const,
        display_order: index + 1,
      })),
    ];
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          version_label: 'v1',
          lifecycle_state: 'published',
          field_mapping_hash: 'field_mapping_hash_1',
        },
        {
          id: 'snapshot_1',
          tenant_id: 'tenant_a',
          field_mapping_version_id: 'policy_version_1',
          catalog_version_id: input.catalogVersionId,
          snapshot_hash: 'snapshot_hash_1',
          lifecycle_state: 'draft',
        },
        {
          authoring_graph_json: JSON.stringify({
            rules: [
              {
                id: 'rule_1',
                rule_key: 'release_rule',
                rule_kind: 'destination_release',
                action: 'map',
                edges,
              },
            ],
          }),
        },
        ...(input.storedCatalogRows !== undefined
          ? [
              {
                entries_json: JSON.stringify(
                  input.storedCatalogRows.map((row) => ({
                    ...row,
                    id: row.id ?? row.entry_id,
                  }))
                ),
              },
            ]
          : []),
        null,
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          lifecycle_state: 'draft',
          revision: 0,
          activations_json: '[]',
        },
      ],
      queryRowSets: [[profileRow], []],
    });
    return new IdentityMappingControlPlaneRepository(
      adapter,
      () => 1000,
      createAdapter({ queryRows: [] })
    );
  }
  const activate = (repository: IdentityMappingControlPlaneRepository) =>
    repository.activateFieldMappingVersion('tenant_a', 'policy_1', 'policy_version_1', {
      snapshotId: 'snapshot_1',
      activationScope: { kind: 'tenant', id: 'tenant_a' },
    });
  const storedRow = (classification: string) => ({
    entry_id: 'entry_vault',
    stable_field_id: 'field.canonical.vault',
    namespace: 'authrim.canonical',
    path: 'vault',
    target_taxonomy: 'canonical',
    value_type: 'string',
    cardinality: 'single',
    classification,
  });
  const vaultRef = {
    namespace: 'authrim.profile',
    path: 'vault',
    catalogEntryId: 'field.canonical.vault',
  };

  it.each(['key_material', 'secret', 'credential', 'token'])(
    'rejects activation when a %s source goes to a public destination',
    async (classification) => {
      const repository = activationFixture({
        catalogVersionId: 'catalog_version_stored',
        sourceRef: vaultRef,
        destinationType: 'saml',
        claim: { name: 'target', classification: 'public' },
        storedCatalogRows: [storedRow(classification)],
      });
      await expect(activate(repository)).rejects.toMatchObject({
        status: 400,
        message: stringContaining('cannot lower classification'),
      });
    }
  );

  it('activates a key_material source going to a key_material destination', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      sourceRef: vaultRef,
      destinationType: 'saml',
      claim: { name: 'target', classification: 'key_material' },
      storedCatalogRows: [storedRow('key_material')],
    });
    await expect(activate(repository)).resolves.toMatchObject({ lifecycleState: 'active' });
  });

  it('rejects activation of a SAML attribute from a source whose classification is unknown', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      storedCatalogRows: [],
      sourceRef: { namespace: 'authrim.claim', path: 'email' },
      destinationType: 'saml',
      claim: { name: 'target', classification: 'public' },
    });
    await expect(activate(repository)).rejects.toMatchObject({
      status: 400,
      message: stringContaining('mapping source classification is unknown'),
    });
  });

  it('rejects activation from a runtime-defined source that reads another path', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      storedCatalogRows: [],
      sourceRef: {
        namespace: 'authrim.profile',
        path: 'email',
        catalogEntryId: 'system.identity.edu_person_assurance',
      },
      destinationType: 'saml',
      claim: { name: 'target', classification: 'public' },
    });
    await expect(activate(repository)).rejects.toMatchObject({ status: 400 });
  });

  it.each([
    ['a source side that says destination', { ...vaultRef, side: 'destination' }],
    ['a source side that says anything else', { ...vaultRef, side: 'both' }],
  ])('rejects activation with %s, instead of skipping the edge', async (_name, sourceRef) => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      sourceRef,
      destinationType: 'saml',
      claim: { name: 'target', classification: 'public' },
      storedCatalogRows: [storedRow('key_material')],
    });
    await expect(activate(repository)).rejects.toMatchObject({
      status: 400,
      message: stringContaining('must be a source and a destination'),
    });
  });

  it('rejects activation when the catalog entry a source names describes another place', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      sourceRef: { ...vaultRef, path: 'something_else' },
      destinationType: 'saml',
      claim: { name: 'target', classification: 'public' },
      storedCatalogRows: [storedRow('key_material')],
    });
    await expect(activate(repository)).rejects.toMatchObject({
      status: 400,
      message: stringContaining('missing from compiled catalog'),
    });
  });

  it('rejects activation when one catalog entry id stands for two sources', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      sourceRef: vaultRef,
      extraSourceRefs: [{ ...vaultRef, path: 'other' }],
      destinationType: 'saml',
      claim: { name: 'target', classification: 'key_material' },
      storedCatalogRows: [storedRow('key_material')],
    });
    await expect(activate(repository)).rejects.toMatchObject({
      status: 400,
      message: stringContaining('different sources'),
    });
  });

  it('judges a spelling of a place by the place: custom_claims.x under the profile is the secret customClaims.x', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      sourceRef: {
        namespace: 'authrim.profile',
        path: 'custom_claims.entitlement',
        catalogEntryId: 'field.canonical.public_spelling',
      },
      destinationType: 'saml',
      claim: { name: 'target', classification: 'public' },
      storedCatalogRows: [
        {
          ...storedRow('public'),
          entry_id: 'entry_public',
          stable_field_id: 'field.canonical.public_spelling',
          namespace: 'authrim.profile',
          path: 'custom_claims.entitlement',
        },
        {
          ...storedRow('secret'),
          entry_id: 'entry_secret',
          stable_field_id: 'field.canonical.secret',
          namespace: 'authrim.custom_claims',
          path: 'entitlement',
        },
      ],
    });
    await expect(activate(repository)).rejects.toMatchObject({
      status: 400,
      message: stringContaining('cannot lower classification'),
    });
  });

  it('does not judge the rules that bring a source profile in, only those that release to a destination', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      sourceRef: vaultRef,
      destinationType: 'saml',
      claim: { name: 'target', classification: 'key_material' },
      storedCatalogRows: [storedRow('key_material')],
      inputRules: true,
    });
    await expect(activate(repository)).resolves.toMatchObject({ lifecycleState: 'active' });
  });

  it('activates over a catalog that holds fields named like members of Object.prototype', async () => {
    const oddRows = ['constructor', '__proto__', 'toString', 'hasOwnProperty'].map((path) => ({
      ...storedRow('internal'),
      entry_id: `entry_${path}`,
      stable_field_id: `field.canonical.${path}`,
      path,
    }));
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      sourceRef: vaultRef,
      destinationType: 'saml',
      claim: { name: 'target', classification: 'key_material' },
      storedCatalogRows: [...oddRows, storedRow('key_material')],
    });
    await expect(activate(repository)).resolves.toMatchObject({ lifecycleState: 'active' });
  });

  it('reads such a field like any other: a constructor field marked secret may not go to a public one', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      sourceRef: {
        namespace: 'authrim.profile',
        path: 'constructor',
        catalogEntryId: 'field.canonical.constructor',
      },
      destinationType: 'saml',
      claim: { name: 'target', classification: 'public' },
      storedCatalogRows: [
        {
          ...storedRow('secret'),
          entry_id: 'entry_c',
          stable_field_id: 'field.canonical.constructor',
          path: 'constructor',
        },
      ],
    });
    await expect(activate(repository)).rejects.toMatchObject({
      status: 400,
      message: stringContaining('cannot lower classification'),
    });
  });

  it('classifies a source by the place it reads: a namespace other than the catalog entry’s is the same field', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      sourceRef: { namespace: 'authrim.claim', path: 'vault' },
      destinationType: 'saml',
      claim: { name: 'target', classification: 'public' },
      storedCatalogRows: [storedRow('key_material')],
    });
    await expect(activate(repository)).rejects.toMatchObject({
      status: 400,
      message: stringContaining('cannot lower classification'),
    });
  });

  it('leaves a source of an unknown namespace to a non-SAML destination as it was', async () => {
    const repository = activationFixture({
      catalogVersionId: 'catalog_version_stored',
      storedCatalogRows: [],
      sourceRef: { namespace: 'authrim.claim', path: 'email' },
      destinationType: 'oidc',
      claim: { claimName: 'target', classification: 'public', requiredScopes: [] },
    });
    await expect(activate(repository)).resolves.toMatchObject({ lifecycleState: 'active' });
  });

  it('deactivates an active field mapping set version', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          lifecycle_state: 'active',
          active_version_id: 'policy_version_1',
          revision: 1,
          activations_json: JSON.stringify([
            {
              id: 'activation_1',
              field_mapping_version_id: 'policy_version_1',
              lifecycle_state: 'active',
              active_from: 500,
              active_until: null,
            },
          ]),
        },
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          lifecycle_state: 'active',
          compiled_snapshots_json: JSON.stringify([
            {
              id: 'snapshot_1',
              snapshot_hash: 'snapshot_hash_1',
              lifecycle_state: 'active',
              compiled_at: 500,
              activated_at: 600,
            },
          ]),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const result = await repository.deactivateFieldMappingVersion(
      'tenant_a',
      'policy_1',
      'policy_version_1'
    );

    expect(result).toMatchObject({
      id: 'policy_version_1',
      tenantId: 'tenant_a',
      fieldMappingSetId: 'policy_1',
      lifecycleState: 'published',
      deactivatedAt: 1000,
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('UPDATE field_mapping_versions'),
      expect.stringContaining('UPDATE field_mapping_sets'),
    ]);
    // The snapshots are found through the set the version is in, not by the version alone.
    expect(adapter.executes[0].sql).toContain('field_mapping_set_id = ?');
  });

  it('does not deactivate a version that is not in the set', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.deactivateFieldMappingVersion('tenant_a', 'policy_1', 'version_of_another_set')
    ).rejects.toMatchObject({ status: 404 });
    expect(adapter.executes).toEqual([]);
  });

  it('repairs parent lifecycle state when an already-active version is activated again', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_version_1',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          version_label: 'v1',
          lifecycle_state: 'published',
          field_mapping_hash: 'field_mapping_hash_1',
        },
        {
          id: 'snapshot_1',
          tenant_id: 'tenant_a',
          field_mapping_version_id: 'policy_version_1',
          catalog_version_id: 'catalog_version_1',
          snapshot_hash: 'snapshot_hash_1',
          lifecycle_state: 'active',
        },
        {
          authoring_graph_json: JSON.stringify({ rules: [] }),
        },
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          lifecycle_state: 'published',
          active_version_id: null,
          activations_json: JSON.stringify([
            {
              id: 'activation_1',
              field_mapping_version_id: 'policy_version_1',
              lifecycle_state: 'active',
            },
          ]),
        },
      ],
      queryRows: [
        {
          id: 'policy_version_0',
          tenant_id: 'tenant_a',
          field_mapping_set_id: 'policy_1',
          lifecycle_state: 'active',
          compiled_snapshot_state: 'active',
          compiled_snapshots_json: '[]',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.activateFieldMappingVersion('tenant_a', 'policy_1', 'policy_version_1', {
        snapshotId: 'snapshot_1',
        activationScope: { kind: 'tenant' },
      })
    ).resolves.toMatchObject({
      id: 'activation_1',
      lifecycleState: 'active',
      alreadyActive: true,
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('UPDATE field_mapping_versions'),
      expect.stringContaining('UPDATE field_mapping_versions'),
      expect.stringContaining('UPDATE field_mapping_sets'),
    ]);
  });

  it('prevents idempotency-key reuse with a different request hash', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          request_hash: 'previous_hash',
          response_ref: null,
          status: 'in_progress',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.runIdempotent(
        'tenant_a',
        'policy.create',
        'idem-1',
        { fieldMappingKey: 'new' },
        async () => ({
          id: 'policy_1',
        })
      )
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects sensitive policy metadata before persistence', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          field_mapping_key: 'default',
          display_name: 'Default field mapping set',
          description: null,
          lifecycle_state: 'draft',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        rules: [
          {
            ruleKey: 'unsafe',
            ruleKind: 'mapping',
            action: 'allow',
            metadata: {
              rawValue: 'person@example.test',
            },
          },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  describe('mapping edges that target a claim only the evidence may state', () => {
    const register = (targetRef: Record<string, unknown>) => {
      const adapter = createAdapter({
        queryOneRows: [
          {
            id: 'policy_1',
            tenant_id: 'tenant_a',
            field_mapping_key: 'default',
            display_name: 'Default field mapping set',
            description: null,
            lifecycle_state: 'draft',
          },
        ],
      });
      const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
      return {
        adapter,
        result: repository.createFieldMappingVersion('tenant_a', 'policy_1', {
          versionLabel: 'v1',
          rules: [
            {
              ruleKey: 'assurance',
              ruleKind: 'mapping',
              action: 'allow',
              edges: [
                {
                  sourceRef: { side: 'source', namespace: 'user', path: 'department' },
                  targetRef,
                },
              ],
            },
          ],
        }),
      };
    };

    it.each(['eduperson_assurance', 'verified_claims'])(
      'rejects %s however the reference spells it (path, fieldKey or nodeId)',
      async (claim) => {
        for (const spelling of ['path', 'fieldKey', 'nodeId']) {
          const { adapter, result } = register({
            side: 'destination',
            namespace: 'oidc.claim',
            [spelling]: claim,
          });
          await expect(result, `${spelling}:${claim}`).rejects.toMatchObject({
            status: 400,
            code: 'invalid_request',
          });
          expect(adapter.executes).toHaveLength(0);
        }
      }
    );

    it('rejects it when the reference gives no namespace, which the runtime reads as unknown', async () => {
      const { result } = register({ side: 'destination', fieldKey: 'eduperson_assurance' });
      await expect(result).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    });
  });

  it('returns a conflict for duplicate field mapping version labels', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          field_mapping_key: 'default',
          display_name: 'Default field mapping set',
          description: null,
          lifecycle_state: 'draft',
        },
        { id: 'policy_version_existing' },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'ui-draft-2026-06-11T03:08:22.296Z',
        rules: [],
      })
    ).rejects.toMatchObject({
      status: 409,
      code: 'conflict',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects saving when a mapping-required source field is not connected', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          field_mapping_key: 'default',
          display_name: 'Default field mapping set',
          description: null,
          lifecycle_state: 'draft',
        },
      ],
      queryRows: [
        {
          id: 'source_profile_1',
          profile_key: 'scim_users',
          source_type: 'scim',
          schema_json: JSON.stringify({
            sourceType: 'scim',
            attributes: [
              { name: 'userName', mappingRequired: true },
              { name: 'displayName', mappingRequired: false },
            ],
          }),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        sourceProfileIds: ['source-profile-source_profile_1'],
        rules: [
          {
            ruleKey: 'display-name',
            ruleKind: 'source_mapping',
            action: 'map',
            edges: [
              {
                sourceRef: {
                  profileId: 'source-profile-source_profile_1',
                  namespace: 'scim.attribute',
                  path: 'displayName',
                },
                targetRef: { namespace: 'authrim.profile', path: 'display_name' },
              },
            ],
          },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'mapping-required source fields are not connected: scim_users:userName',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('saves when every mapping-required source field is connected', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          field_mapping_key: 'default',
          display_name: 'Default field mapping set',
          description: null,
          lifecycle_state: 'draft',
        },
        null,
      ],
      queryRows: [
        {
          id: 'source_profile_1',
          profile_key: 'scim_users',
          source_type: 'scim',
          schema_json: JSON.stringify({
            sourceType: 'scim',
            attributes: [{ name: 'userName', mappingRequired: true }],
          }),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        sourceProfileIds: ['source-profile-source_profile_1'],
        rules: [
          {
            ruleKey: 'user-name',
            ruleKind: 'source_mapping',
            action: 'map',
            edges: [
              {
                sourceRef: {
                  profileId: 'source-profile-source_profile_1',
                  namespace: 'scim.attribute',
                  path: 'userName',
                },
                targetRef: { namespace: 'authrim.profile', path: 'preferred_username' },
              },
            ],
          },
        ],
      })
    ).resolves.toMatchObject({
      fieldMappingSetId: 'policy_1',
      versionLabel: 'v1',
    });
    expect(
      adapter.executes.some((item) => item.sql.includes('INSERT INTO field_mapping_versions'))
    ).toBe(true);
  });

  it('provisions a dedicated hash key only after complete authored-version validation', async () => {
    const provision = vi.fn(async () => ({ kid: 'synthetic-hash-key' }));
    const read = vi.fn();
    const idFromName = vi.fn();
    const environment = {
      KEY_MANAGER: {
        idFromName,
        get: () => ({ provisionMappingHashKeyRpc: provision, getExistingSecretRpc: read }),
      },
    };
    const targetRef = { side: 'destination', namespace: 'oidc.claim', path: 'name' };
    const rules = [
      {
        ruleKey: 'hash',
        ruleKind: 'mapping',
        action: 'allow',
        targetRef,
        edges: [{ sourceRef: { side: 'source', namespace: 'csv', path: 'name' }, targetRef }],
        transforms: [
          { operation: 'hash', parameters: { encoding: 'hex' }, inputs: [{ edgeIndex: 0 }] },
        ],
        output: { stepIndex: 0 },
      },
    ];
    for (const valid of [false, true]) {
      const adapter = createAdapter({
        queryOneRows: [
          {
            id: 'policy_1',
            tenant_id: 'tenant_a',
            field_mapping_key: 'default',
            display_name: 'Default',
            description: null,
            lifecycle_state: 'draft',
          },
        ],
      });
      const app = new Hono<{ Bindings: Env }>();
      app.post('/save', async (c) => {
        const repository = new BaseRepository(adapter, () => 1000, undefined, undefined, c.env);
        try {
          return c.json(
            await repository.createFieldMappingVersion('tenant_a', 'policy_1', {
              versionLabel: 'v1',
              rules: rules.map((rule) => ({
                ...rule,
                transforms: rule.transforms.map((step) => ({
                  ...step,
                  parameters: valid ? step.parameters : { encoding: 'plain-sha' },
                })),
              })),
            })
          );
        } catch (error) {
          return c.json({ error: error instanceof Error ? error.message : 'refused' }, 400);
        }
      });
      const response = await app.request('/save', { method: 'POST' }, environment);
      expect(response.status, await response.text()).toBe(valid ? 200 : 400);
      expect(provision).toHaveBeenCalledTimes(valid ? 1 : 0);
      expect(
        adapter.executes.some((entry) => entry.sql.includes('INSERT INTO field_mapping_versions'))
      ).toBe(valid);
    }
    expect(idFromName).toHaveBeenCalledWith('tenant_a-v3');
    expect(read).not.toHaveBeenCalled();
  });

  describe('value_map table persistence bounds', () => {
    const save = (
      entries: string,
      extraParameters: Record<string, unknown> = {},
      metadata?: Record<string, unknown>
    ) => {
      const adapter = createAdapter({
        queryOneRows: [
          {
            id: 'policy_1',
            tenant_id: 'tenant_a',
            field_mapping_key: 'default',
            display_name: 'Default',
            description: null,
            lifecycle_state: 'draft',
          },
          null,
        ],
      });
      const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
      const targetRef = { side: 'destination', namespace: 'oidc.claim', path: 'name' };
      return {
        adapter,
        result: repository.createFieldMappingVersion('tenant_a', 'policy_1', {
          versionLabel: 'v1',
          rules: [
            {
              metadata,
              ruleKey: 'mapped-name',
              ruleKind: 'mapping',
              action: 'allow',
              targetRef,
              edges: [{ sourceRef: { side: 'source', namespace: 'csv', path: 'name' }, targetRef }],
              transforms: [
                {
                  operation: 'value_map',
                  parameters: { entries, otherwise: 'as_is', ...extraParameters },
                  inputs: [{ edgeIndex: 0 }],
                },
              ],
              output: { stepIndex: 0 },
            },
          ],
        }),
      };
    };
    const table = (bytes: number, character = 'x') => {
      const framing = JSON.stringify([['a', '']]).length;
      return JSON.stringify([
        ['a', character.repeat((bytes - framing) / new TextEncoder().encode(character).byteLength)],
      ]);
    };

    it('persists the reproduced 80-row, 5111-byte table through the complete save path', async () => {
      const pairs = Array.from({ length: 80 }, (_, i) => [String(i), 'x'.repeat(50)]);
      pairs[0][1] += 'x'.repeat(5111 - JSON.stringify(pairs).length);
      const entries = JSON.stringify(pairs);
      expect(new TextEncoder().encode(entries).byteLength).toBe(5111);
      const { result, adapter } = save(entries);
      await expect(result).resolves.toMatchObject({ fieldMappingSetId: 'policy_1' });
      const written = adapter.executes.find((item) =>
        item.sql.includes('INSERT INTO field_mapping_versions')
      );
      const graph = JSON.parse(String(written?.params[8])) as {
        rules: Array<{ steps: Array<{ parameters_json: string }> }>;
      };
      expect(graph.rules[0]?.steps[0]?.parameters_json).toBe(
        JSON.stringify({ entries, otherwise: 'as_is' })
      );
    });

    it.each(['x', 'é'])('persists the exact shared UTF-8 byte limit (%s)', async (character) => {
      const entries = table(TRANSFORM_LIMITS.tableBytes, character);
      expect(new TextEncoder().encode(entries).byteLength).toBe(TRANSFORM_LIMITS.tableBytes);
      const sourceRef = {
        side: 'source',
        namespace: 'csv',
        path: 'name',
      } satisfies import('@authrim/ar-lib-field-mapping/contract').FieldRef;
      expect(
        executeTransformStep({
          step: {
            id: 'map',
            operation: 'value_map',
            inputEdgeIds: ['in'],
            outputTargetRef: sourceRef,
            parameters: { entries, otherwise: 'as_is' },
          },
          edgeValues: new Map([['in', { sourceRef, value: 'a' }]]),
        }).value
      ).toBeDefined();
      const { result, adapter } = save(entries);
      await expect(result).resolves.toMatchObject({ fieldMappingSetId: 'policy_1' });
      expect(
        adapter.executes.some((item) => item.sql.includes('INSERT INTO field_mapping_versions'))
      ).toBe(true);
    });

    it('rejects one byte over the shared limit before persistence', async () => {
      const { result, adapter } = save(table(TRANSFORM_LIMITS.tableBytes) + ' ');
      await expect(result).rejects.toMatchObject({
        status: 400,
        message: stringContaining('16384 bytes'),
      });
      expect(adapter.executes).toHaveLength(0);
    });

    it('enforces the shared row limit through the complete save path', async () => {
      for (const rows of [TRANSFORM_LIMITS.tableRows, TRANSFORM_LIMITS.tableRows + 1]) {
        const entries = JSON.stringify(Array.from({ length: rows }, (_, i) => [String(i), 'x']));
        const { result, adapter } = save(entries);
        if (rows === TRANSFORM_LIMITS.tableRows) await expect(result).resolves.toBeDefined();
        else {
          await expect(result).rejects.toMatchObject({ status: 400 });
          expect(adapter.executes).toHaveLength(0);
        }
      }
    });

    it('does not grant the table budget to table-shaped policy metadata', async () => {
      const { result, adapter } = save(
        '[]',
        {},
        {
          operation: 'value_map',
          parameters: { entries: table(TRANSFORM_LIMITS.tableBytes) },
        }
      );
      await expect(result).rejects.toMatchObject({
        status: 400,
        message: stringContaining('4096 characters'),
      });
      expect(adapter.executes).toHaveLength(0);
    });

    it('keeps the ordinary 4096-character limit for other transform settings', async () => {
      const { result, adapter } = save('[]', {
        fallbackValue: 'x'.repeat(4097),
        otherwise: 'fixed',
      });
      await expect(result).rejects.toMatchObject({
        status: 400,
        message: stringContaining('4096 characters'),
      });
      expect(adapter.executes).toHaveLength(0);
    });
  });

  it('saves a destination-only mapping without validating an unrelated SCIM source profile', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          field_mapping_key: 'oidc-release',
          display_name: 'OIDC release',
          description: null,
          lifecycle_state: 'draft',
        },
        null,
      ],
      queryRows: [
        {
          id: 'source_profile_scim',
          profile_key: 'scim_users',
          source_type: 'scim',
          schema_json: JSON.stringify({
            sourceType: 'scim',
            attributes: [{ name: 'userName', mappingRequired: true }],
          }),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        sourceProfileIds: [],
        rules: [
          {
            ruleKey: 'release-email',
            ruleKind: 'destination_release',
            action: 'map',
            edges: [
              {
                sourceRef: {
                  namespace: 'authrim.profile',
                  path: 'email',
                  role: 'target',
                },
                targetRef: {
                  namespace: 'oidc.claim',
                  path: 'email',
                  role: 'destination',
                  profileId: 'destination-profile-destination_profile_oidc',
                },
              },
            ],
          },
        ],
      })
    ).resolves.toMatchObject({
      fieldMappingSetId: 'policy_1',
      versionLabel: 'v1',
    });
    expect(
      adapter.executes.some((item) => item.sql.includes('INSERT INTO field_mapping_versions'))
    ).toBe(true);
  });

  it('rejects sensitive policy rule references before persistence', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        rules: [
          {
            ruleKey: 'unsafe-edge',
            ruleKind: 'mapping',
            action: 'allow',
            edges: [
              {
                sourceRef: {
                  namespace: 'csv',
                  path: 'email',
                  rawValue: 'person@example.test',
                },
                targetRef: {
                  namespace: 'authrim.profile',
                  path: 'email',
                },
              },
            ],
          },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects mapping edges that target OIDC protocol claims', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        rules: [
          {
            ruleKey: 'unsafe-acr-destination',
            ruleKind: 'mapping',
            action: 'allow',
            edges: [
              {
                sourceRef: { side: 'source', namespace: 'authrim.profile', path: 'assurance' },
                targetRef: { side: 'destination', namespace: 'oidc.claim', path: 'acr' },
              },
            ],
          },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects oversized or unsupported policy transforms before persistence', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        rules: [
          {
            ruleKey: 'unsafe-transform',
            ruleKind: 'mapping',
            action: 'allow',
            edges: [
              {
                sourceRef: { namespace: 'csv', path: 'email' },
                targetRef: { namespace: 'authrim.profile', path: 'email' },
              },
            ],
            transforms: [
              {
                inputs: [{ edgeIndex: 0 }],
                operation: 'custom_script',
                parameters: {},
              },
            ],
          },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it.each(['oidc_pairwise_sub', 'saml_edu_person_targeted_id'])(
    'refuses to save a version that uses the removed operation %s',
    async (operation) => {
      const adapter = createAdapter({});
      const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

      await expect(
        repository.createFieldMappingVersion('tenant_a', 'policy_1', {
          versionLabel: 'v1',
          rules: [
            {
              ruleKey: 'removed-operation',
              ruleKind: 'mapping',
              action: 'allow',
              edges: [
                {
                  sourceRef: { namespace: 'csv', path: 'email' },
                  targetRef: { namespace: 'authrim.profile', path: 'email' },
                },
              ],
              transforms: [{ inputs: [{ edgeIndex: 0 }], operation, parameters: {} }],
            },
          ],
        })
      ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
      expect(adapter.executes).toHaveLength(0);
    }
  );

  it('accepts a persistent identifier only with no input edge, its own target and valid settings', async () => {
    const target = { side: 'destination', namespace: 'oidc.claim', path: 'sub' };
    const base = { input: 'account', format: 'plain', algorithm: 'authrim_sha256' };
    const attempt = (
      transform: Record<string, unknown>,
      edges: Array<Record<string, unknown>> = []
    ) => {
      const adapter = createAdapter({});
      const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
      return {
        adapter,
        saved: repository.createFieldMappingVersion('tenant_a', 'policy_1', {
          versionLabel: 'v1',
          rules: [
            {
              ruleKey: 'pairwise',
              ruleKind: 'mapping',
              action: 'allow',
              edges: edges as never,
              transforms: [{ operation: 'persistent_identifier', ...transform }],
            },
          ],
        }),
      };
    };
    const email = {
      sourceRef: { namespace: 'oidc.claim', path: 'email' },
      targetRef: { side: 'destination', namespace: 'oidc.claim', path: 'email' },
    };
    for (const [transform, edges] of [
      // An input edge (the old form).
      [{ edgeIndex: 0, targetRef: target, parameters: base }, [email]],
      // A target that is not a destination, not OIDC / SAML, or a reserved claim.
      [{ targetRef: { ...target, side: 'source' }, parameters: base }, []],
      [{ targetRef: { ...target, namespace: 'authrim.profile' }, parameters: base }, []],
      [{ targetRef: { ...target, path: 'iss' }, parameters: base }, []],
      // What it is made from: missing, another value, a source without a name.
      [{ targetRef: target, parameters: { format: 'plain', algorithm: 'authrim_sha256' } }, []],
      [{ targetRef: target, parameters: { ...base, input: 'email' } }, []],
      [{ targetRef: target, parameters: { ...base, input: 'source' } }, []],
      [{ targetRef: target, parameters: { ...base, input: 'source', source: 'Bad Name' } }, []],
      [{ targetRef: target, parameters: { ...base, source: 'staff' } }, []],
      // An algorithm that does not exist, a missing format, a setting it does not have.
      [{ targetRef: target, parameters: { ...base, algorithm: 'md5' } }, []],
      [{ targetRef: target, parameters: { input: 'account', algorithm: 'shibboleth' } }, []],
      [{ targetRef: target, parameters: { ...base, algorithm: 'shibboleth', secret: 'x' } }, []],
      // Settings that pass one by one but not together.
      [{ targetRef: target, parameters: { ...base, salt: 'Bad Name' } }, []],
      [{ targetRef: target, parameters: { ...base, format: 'saml_pairwise_id' } }, []],
      [{ targetRef: target, parameters: { ...base, encoding: 'base32' } }, []],
      // Settings for SAML on an OIDC claim.
      [{ targetRef: target, parameters: { ...base, format: 'saml_targeted_id' } }, []],
      [{ targetRef: target, parameters: { ...base, audience: 'sp_entity_id' } }, []],
      [{ targetRef: target, parameters: { ...base, algorithm: 'simplesamlphp_targeted_id' } }, []],
    ] as Array<[Record<string, unknown>, Array<Record<string, unknown>>]>) {
      const { adapter, saved } = attempt(transform, edges);
      await expect(saved, JSON.stringify(transform)).rejects.toMatchObject({
        status: 400,
        code: 'invalid_request',
      });
      expect(adapter.executes).toHaveLength(0);
    }
    // A targetRef on any other step.
    const other = attempt({ operation: 'trim', inputs: [{ edgeIndex: 0 }], targetRef: target }, [
      email,
    ]);
    await expect(other.saved).rejects.toMatchObject({ status: 400 });
    // Two identifier steps into one target.
    const twice = createAdapter({});
    await expect(
      new IdentityMappingControlPlaneRepository(twice, () => 1000).createFieldMappingVersion(
        'tenant_a',
        'policy_1',
        {
          versionLabel: 'v1',
          rules: [
            {
              ruleKey: 'pairwise',
              ruleKind: 'mapping',
              action: 'allow',
              transforms: [
                { operation: 'persistent_identifier', targetRef: target, parameters: base },
                { operation: 'persistent_identifier', targetRef: target, parameters: base },
              ],
            },
          ],
        }
      )
    ).rejects.toMatchObject({ status: 400 });
    expect(twice.executes).toHaveLength(0);
    // Two identifier steps into one target in different rules (one suppressed by an exception
    // must not leave the other's value there), or another rule's edge writing it.
    for (const other of [
      {
        ruleKey: 'second',
        ruleKind: 'mapping',
        action: 'allow',
        transforms: [{ operation: 'persistent_identifier', targetRef: target, parameters: base }],
      },
      {
        ruleKey: 'second',
        ruleKind: 'mapping',
        action: 'allow',
        edges: [{ sourceRef: { namespace: 'oidc.claim', path: 'email' }, targetRef: target }],
      },
    ]) {
      const crossRule = createAdapter({});
      await expect(
        new IdentityMappingControlPlaneRepository(crossRule, () => 1000).createFieldMappingVersion(
          'tenant_a',
          'policy_1',
          {
            versionLabel: 'v1',
            rules: [
              {
                ruleKey: 'pairwise',
                ruleKind: 'mapping',
                action: 'allow',
                transforms: [
                  { operation: 'persistent_identifier', targetRef: target, parameters: base },
                ],
              },
              other as never,
            ],
          }
        )
      ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
      expect(crossRule.executes).toHaveLength(0);
    }
    for (const parameters of [
      { ...base, algorithm: 'keycloak_sha256', audience: 'sector' },
      { ...base, input: 'source', source: 'staff' },
    ]) {
      const { saved } = attempt({ targetRef: target, parameters });
      // Past the checks: what stops it now is only that this test has no set to add it to.
      await expect(saved).rejects.toMatchObject({ status: 404, code: 'not_found' });
    }
  });

  it('refuses duplicate outputs and accepts multi-input graphs before looking up the set', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    const edge = {
      sourceRef: { side: 'source', namespace: 'csv', path: 'email' },
      targetRef: { side: 'destination', namespace: 'oidc.claim', path: 'email' },
    };
    const rule = {
      ruleKey: 'a',
      ruleKind: 'mapping',
      action: 'allow',
      edges: [edge],
      output: { edgeIndex: 0 },
    };
    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        rules: [rule, structuredClone({ ...rule, ruleKey: 'b' })],
      })
    ).rejects.toMatchObject({ status: 400, code: 'duplicate_target' });
    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        rules: [
          {
            ...rule,
            edges: [edge, structuredClone(edge)],
            output: { stepIndex: 0 },
            transforms: [
              {
                operation: 'concat',
                inputs: [{ edgeIndex: 0 }, { edgeIndex: 1 }],
              },
            ],
          },
        ],
      })
    ).rejects.toMatchObject({ status: 404, code: 'not_found' });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects duplicate field mapping rule keys before persistence', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFieldMappingVersion('tenant_a', 'policy_1', {
        versionLabel: 'v1',
        rules: [
          {
            ruleKey: 'ui-duplicate',
            ruleKind: 'destination_transform',
            action: 'map',
          },
          {
            ruleKey: 'ui-duplicate',
            ruleKind: 'destination_transform',
            action: 'map',
          },
        ],
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
      message: 'rules[1].ruleKey must be unique',
    });
    expect(adapter.executes).toHaveLength(0);
  });
});

describe('IdentityMappingControlPlaneRepository identity registry operations', () => {
  it('stores source authority contracts and queues projection work without raw values', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const authority = await repository.createSourceAuthorityContract('tenant_a', {
      sourceType: 'scim',
      sourceId: 'scim-directory',
      fieldRef: { namespace: 'authrim.profile', path: 'email' },
      authorityActions: ['write', 'verify'],
      condition: { assuranceLevel: 'ial2' },
      priority: 10,
    });
    const event = await repository.recordMappingEvent('tenant_a', {
      eventType: 'identity.binding.matched',
      sourceId: 'scim-directory',
      subjectId: 'subject-1',
      outcome: 'matched',
      reasonCodes: ['identity.hard_match'],
      traceRef: 'trace://identity/1',
    });
    const outbox = await repository.enqueueProjectionOutbox('tenant_a', {
      eventType: 'subject.updated',
      subjectId: 'subject-1',
      aggregateType: 'identity_subject',
      aggregateId: 'subject-1',
      payload: { changedFields: ['email'] },
    });

    expect(authority.priority).toBe(10);
    expect(event.reasonCodes).toEqual(['identity.hard_match']);
    expect(logCalls.emit.mock.calls.at(-1)?.[1]).toMatchObject({
      sourceDataset: 'admin.mapping_events',
      row: { event_type: 'identity.binding.matched', outcome: 'matched' },
    });
    expect(outbox.status).toBe('pending');
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO mapping_profile_versions'),
      expect.stringContaining('INSERT INTO admin_event_outbox'),
    ]);
  });

  it('evaluates source authority contracts by source, action, and field ref', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'authority-1',
          tenant_id: 'tenant_a',
          source_type: 'scim',
          source_id: 'scim-directory',
          field_ref_json: JSON.stringify({ namespace: 'authrim.profile', path: 'email' }),
          authority_actions_json: JSON.stringify(['write', 'verify']),
          condition_json: null,
          priority: 10,
          lifecycle_state: 'active',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.evaluateSourceAuthorityContract('tenant_a', {
        sourceType: 'scim',
        sourceId: 'scim-directory',
        fieldRef: { path: 'email', namespace: 'authrim.profile' },
        authorityAction: 'write',
      })
    ).resolves.toMatchObject({
      allowed: true,
      contractId: 'authority-1',
      reasonCode: 'source_authority.allowed',
    });

    await expect(
      repository.evaluateSourceAuthorityContract('tenant_a', {
        sourceType: 'scim',
        sourceId: 'scim-directory',
        fieldRef: { namespace: 'authrim.profile', path: 'email' },
        authorityAction: 'revoke',
      })
    ).resolves.toMatchObject({
      allowed: false,
      contractId: null,
      reasonCode: 'source_authority.no_matching_active_contract',
    });
  });

  it('creates replay and projection jobs with safe scoped payloads', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const projectionJob = await repository.createProjectionJob('tenant_a', {
      jobType: 'tenant_discovery_rebuild',
      scope: { tenantId: 'tenant_a', subjectIds: ['subject-1'] },
    });
    const replayJob = await repository.createReplayJob('tenant_a', {
      replayType: 'field_mapping_impact',
      impactScope: { fieldMappingVersionId: 'policy-version-1' },
    });
    const projection = await repository.upsertAdminSearchProjection('tenant_a', {
      id: 'projection-1',
      subjectId: 'subject-1',
      projectionKind: 'identity_summary',
      projection: { displayLabel: 'Ada L.', matchReasons: ['email_domain'] },
      classification: 'internal',
    });

    expect(projectionJob.status).toBe('queued');
    expect(replayJob.status).toBe('queued');
    expect(projection.id).toBe('projection-1');
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO admin_jobs'),
      expect.stringContaining('INSERT INTO admin_jobs'),
      expect.stringContaining('INSERT INTO admin_search_projections'),
    ]);
  });

  it('rejects sensitive projection and outbox payloads', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.enqueueProjectionOutbox('tenant_a', {
        eventType: 'subject.updated',
        aggregateType: 'identity_subject',
        aggregateId: 'subject-1',
        payload: { rawValue: 'person@example.edu' },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });

    await expect(
      repository.upsertAdminSearchProjection('tenant_a', {
        projectionKind: 'identity_summary',
        projection: { token: 'secret-token' },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });

    expect(adapter.executes).toHaveLength(0);
  });
});

describe('IdentityMappingControlPlaneRepository review and notification operations', () => {
  it('creates redacted review tasks and records idempotent state transitions', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'review-task-1',
          status: 'open',
          subject_id: 'subject-1',
          account_id: 'account-1',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const task = await repository.createReviewTask('tenant_a', {
      taskType: 'identity_link_review',
      subjectId: 'subject-1',
      accountId: 'account-1',
      priority: 20,
      payload: {
        source: 'saml',
        destination: 'oidc',
        riskSummary: 'verified-anchor candidate requires admin approval',
      },
    });
    const transition = await repository.transitionReviewTask('tenant_a', 'review-task-1', {
      status: 'approved',
      assignedTo: 'admin-1',
      reasonCodes: ['admin_approved_candidate_link'],
    });

    expect(task.status).toBe('open');
    expect(transition).toMatchObject({
      previousStatus: 'open',
      status: 'approved',
      idempotent: false,
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO identity_mapping_reviews'),
      expect.stringContaining('UPDATE identity_mapping_reviews'),
    ]);
  });

  it('lists review tasks with safe filters for the resolution center', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'review-task-1',
          tenant_id: 'tenant_a',
          task_type: 'mapping_conflict',
          subject_id: 'subject-1',
          account_id: null,
          status: 'open',
          priority: 30,
          assigned_to: 'admin-1',
          payload_json: JSON.stringify({
            title: 'Department conflict needs review',
            source: 'SCIM Directory',
            riskSummary: 'Two trusted sources disagree on a non-PII department label.',
          }),
          due_at: null,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const tasks = await repository.listReviewTasks('tenant_a', {
      status: 'open',
      taskType: 'mapping_conflict',
      assignedTo: 'admin-1',
      limit: 500,
    });

    expect(tasks).toEqual([
      expect.objectContaining({
        id: 'review-task-1',
        tenantId: 'tenant_a',
        taskType: 'mapping_conflict',
        status: 'open',
        priority: 30,
        assignedTo: 'admin-1',
        payload: objectContaining({
          title: 'Department conflict needs review',
        }),
      }),
    ]);
    expect(adapter.queries[0]).toEqual({
      sql: stringContaining('FROM identity_mapping_reviews'),
      params: ['tenant_a', 'open', 'mapping_conflict', 'admin-1', 200],
    });
  });

  it('fails closed when stored review task payload contains raw identifiers', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'review-task-raw',
          tenant_id: 'tenant_a',
          task_type: 'identity_link_review',
          subject_id: null,
          account_id: null,
          status: 'open',
          priority: 10,
          assigned_to: null,
          payload_json: JSON.stringify({ email: 'person@example.test' }),
          due_at: null,
          created_at: 1000,
          updated_at: 1000,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(repository.listReviewTasks('tenant_a')).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
  });

  it('groups bulk review impact without storing raw values', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const group = await repository.createReviewTaskGroup('tenant_a', {
      groupKey: 'bulk-impact:policy-version-1',
      summary: {
        affectedTenant: 'tenant_a',
        source: 'scim-directory',
        destination: 'saml-sp',
        affectedSubjects: 35,
        risk: 'medium',
      },
    });

    expect(group.groupKey).toBe('bulk-impact:policy-version-1');
    expect(adapter.executes[0].sql).toContain('INSERT INTO identity_mapping_reviews');
    expect(String(adapter.executes[0].params[4])).toContain('"affectedSubjects":35');
  });

  it('creates operational notification state for high priority identity mapping events', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const notification = await repository.enqueueOperationalNotification('tenant_a', {
      category: 'identity_mapping_manual_review',
      eventType: 'identity_mapping.review_required',
      severity: 'high',
      subjectType: 'review_task',
      subjectId: 'review-task-1',
      deduplicationKey: 'review-task-1:manual-review',
      payload: {
        reviewTaskId: 'review-task-1',
        reasonCodes: ['candidate_requires_admin_approval'],
      },
    });

    expect(notification).toMatchObject({
      state: 'open',
      severity: 'high',
      category: 'identity_mapping_manual_review',
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO internal_notification_events'),
      expect.stringContaining('INSERT INTO admin_coordination_state'),
      // Its notice in the admin console, written only while the event is open.
      expect.stringContaining('INSERT INTO admin_notices'),
    ]);
    expect(adapter.executes[0].params[6]).toBe('tenant_a:review-task-1:manual-review');
    expect(adapter.executes[2].params).toEqual(
      expect.arrayContaining(['tenant', 'tenant_a', 'high', 'identity_mapping_manual_review'])
    );
  });

  it('returns an existing operational notification state for duplicate deduplication keys', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'notification-state-1',
          notification_event_id: 'notification-event-1',
          state: 'open',
          category: 'identity_mapping_signal',
          event_type: 'identity_mapping.signal',
          severity: 'medium',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const notification = await repository.enqueueOperationalNotification('tenant_a', {
      category: 'identity_mapping_manual_review',
      eventType: 'identity_mapping.review_required',
      severity: 'high',
      subjectType: 'review_task',
      subjectId: 'review-task-1',
      deduplicationKey: 'review-task-1:manual-review',
      payload: {
        reviewTaskId: 'review-task-1',
        reasonCodes: ['candidate_requires_admin_approval'],
      },
    });

    expect(notification).toMatchObject({
      id: 'notification-state-1',
      notificationEventId: 'notification-event-1',
      idempotent: true,
    });
    // Only its console notice, made from the stored event (a no-op if it already has one).
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO admin_notices'),
    ]);
    expect(adapter.executes[0].params).toEqual(
      expect.arrayContaining(['caution', 'identity_mapping_signal', 'notification-event-1'])
    );
  });

  it('raises no notice again for a duplicate of a resolved operational notification', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'notification-state-1',
          notification_event_id: 'notification-event-1',
          state: 'resolved',
          category: 'identity_mapping_signal',
          event_type: 'identity_mapping.signal',
          severity: 'medium',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    await repository.enqueueOperationalNotification('tenant_a', {
      category: 'identity_mapping_signal',
      eventType: 'identity_mapping.signal',
      severity: 'medium',
      subjectType: 'review_task',
      subjectId: 'review-task-1',
      deduplicationKey: 'review-task-1:signal',
      payload: {},
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('acknowledges and resolves operational notification states idempotently', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'notification-state-1',
          state: 'open',
          notification_event_id: 'notification-event-1',
        },
        {
          id: 'notification-state-1',
          state: 'resolved',
          notification_event_id: 'notification-event-1',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.transitionOperationalNotificationState('tenant_a', 'notification-state-1', {
        state: 'resolved',
        assignedTo: 'admin-1',
      })
    ).resolves.toMatchObject({
      previousState: 'open',
      state: 'resolved',
      idempotent: false,
    });
    await expect(
      repository.transitionOperationalNotificationState('tenant_a', 'notification-state-1', {
        state: 'resolved',
      })
    ).resolves.toMatchObject({
      state: 'resolved',
      idempotent: true,
    });
    // The state and its console notice together, then the retry closes a notice left open.
    expect(
      adapter.batches.map((batch) => batch.map((item) => item.sql.trim().slice(0, 40)))
    ).toEqual([
      [
        expect.stringContaining('UPDATE admin_coordination_state'),
        expect.stringContaining('UPDATE admin_notices'),
      ],
      [expect.stringContaining('UPDATE admin_notices')],
    ]);
    expect(adapter.batches[1][0].params).toEqual([1000, 'notification-event-1', 'tenant_a']);
  });

  it('does not acknowledge a state that was resolved meanwhile', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'notification-state-1',
          state: 'open',
          notification_event_id: 'notification-event-1',
        },
      ],
      rowsAffected: 0,
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    await expect(
      repository.transitionOperationalNotificationState('tenant_a', 'notification-state-1', {
        state: 'acknowledged',
      })
    ).resolves.toEqual({ id: 'notification-state-1', state: 'resolved', idempotent: true });
    expect(adapter.executes[0].sql).toContain("status <> 'resolved'");
  });

  it('rejects raw values in review and notification payloads', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createReviewTask('tenant_a', {
        taskType: 'release_review',
        payload: { email: 'person@example.edu' },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });

    await expect(
      repository.enqueueOperationalNotification('tenant_a', {
        category: 'identity_mapping_signal',
        eventType: 'identity_mapping.high_signal',
        severity: 'critical',
        subjectType: 'subject',
        subjectId: 'subject-1',
        payload: { token: 'secret-token' },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects unsupported review statuses and notification categories before storage', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'review-task-1',
          status: 'open',
          subject_id: 'subject-1',
          account_id: null,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.transitionReviewTask('tenant_a', 'review-task-1', {
        status: 'raw_user_supplied_status',
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });

    await expect(
      repository.enqueueOperationalNotification('tenant_a', {
        category: 'storage_registry_security',
        eventType: 'identity_mapping.review_required',
        severity: 'high',
        subjectType: 'review_task',
        subjectId: 'review-task-1',
        payload: {
          reviewTaskId: 'review-task-1',
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });
});

describe('IdentityMappingControlPlaneRepository provisioning assignment operations', () => {
  // Memberships, written on the subject's account database, are covered with real databases in
  // identity-mapping-group-membership-shards.test.ts.
  it('creates groups, entitlements, and ownership records', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        null,
        {
          id: 'group-1',
          group_key: 'faculty',
          display_name: 'Faculty',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createGroup('tenant_a', {
        groupKey: 'faculty',
        displayName: 'Faculty',
        metadata: {
          source: 'provisioning',
        },
      })
    ).resolves.toMatchObject({
      id: 'group-1',
      groupKey: 'faculty',
    });
    await repository.grantEntitlement('tenant_a', {
      subjectId: 'subject-1',
      entitlementType: 'permission',
      entitlementKey: 'profile:read',
      sourceId: 'assignment-rule-1',
      revokePolicy: 'auto',
    });

    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO "groups"'),
      expect.stringContaining('INSERT INTO resource_permissions'),
      expect.stringContaining('INSERT INTO role_assignments'),
    ]);
  });

  it('updates existing subject-only entitlements before inserting duplicates', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'existing-entitlement',
        },
        null,
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.grantEntitlement('tenant_a', {
        subjectId: 'subject-1',
        entitlementType: 'permission',
        entitlementKey: 'profile:read',
      })
    ).resolves.toMatchObject({
      id: 'existing-entitlement',
    });

    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('UPDATE resource_permissions'),
      expect.stringContaining('INSERT INTO role_assignments'),
    ]);
  });

  it('evaluates conditional assignment and grants a group on import, JIT, or registration context', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'assignment-rule-1',
          target_type: 'group',
          target_id: 'group-1',
          condition_json: JSON.stringify({
            eventTypes: ['import', 'jit', 'registration'],
            sourceTypes: ['scim'],
            domains: ['example.edu'],
          }),
          priority: 10,
        },
        // The membership the batch's insert made, read back (the adapter has no batchWithResults).
        { id: 'membership-1', updated_at: 1 },
        null,
      ],
      // The subject has no inactive membership: the reactivation changes no row.
      rowsAffectedFor: (sql) =>
        sql.trimStart().startsWith('UPDATE group_memberships') ? 0 : undefined,
      // The group definition and the roles it carries (none below their wildcard tier).
      queryRowSets: [[{ id: 'group-1', parent_group_id: null, lifecycle_state: 'active' }], []],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const evaluation = await repository.evaluateProvisioningAssignmentRule(
      'tenant_a',
      'assignment-rule-1',
      {
        eventType: 'jit',
        sourceType: 'scim',
        domain: 'example.edu',
        subjectId: 'subject-1',
      }
    );

    expect(logCalls.publication).toHaveBeenCalledWith(
      expect.anything(),
      adapter,
      expect.objectContaining({ sourceDataset: 'core.core_audit_events' })
    );
    expect(evaluation).toMatchObject({
      matched: true,
      outcome: 'assigned',
      targetType: 'group',
      targetId: 'group-1',
    });
    // ONE batch on the account database: the subject's K3 lock (S0), the gated membership insert
    // and the gated reactivation; then the guarded ownership batch.
    const lock = expect.stringContaining('UPDATE identity_accounts SET updated_at = updated_at');
    const membershipInsert = expect.stringContaining('INSERT INTO group_memberships');
    const membershipReactivate = expect.stringContaining('UPDATE group_memberships');
    expect(adapter.queries.map((item) => item.sql)).not.toContainEqual(membershipInsert);
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      lock,
      membershipInsert,
      membershipReactivate,
      expect.stringContaining('INSERT INTO role_assignments'),
    ]);
    expect(adapter.batches).toHaveLength(2);
    expect(adapter.batches[0]?.map((item) => item.sql)).toEqual([
      lock,
      membershipInsert,
      membershipReactivate,
    ]);
    expect(adapter.batches[1]?.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO role_assignments'),
    ]);
  });

  it('records dry-run assignment events without granting memberships or entitlements', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'assignment-rule-1',
          target_type: 'permission',
          target_id: 'profile:read',
          condition_json: JSON.stringify({
            eventTypes: ['import'],
          }),
          priority: 10,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.evaluateProvisioningAssignmentRule('tenant_a', 'assignment-rule-1', {
        eventType: 'import',
        subjectId: 'subject-1',
        dryRun: true,
      })
    ).resolves.toMatchObject({
      matched: true,
      outcome: 'assigned',
      dryRun: true,
    });
    expect(logCalls.emit.mock.calls.at(-1)?.[1]).toMatchObject({
      sourceDataset: 'core.core_audit_events',
      row: { payload_json: expect.stringContaining('dry-run:assignment-rule-1') },
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([]);
  });

  it('does not grant assignments when a persisted rule has malformed condition JSON', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'assignment-rule-1',
          target_type: 'group',
          target_id: 'group-1',
          condition_json: '{not-json',
          priority: 10,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.evaluateProvisioningAssignmentRule('tenant_a', 'assignment-rule-1', {
        eventType: 'jit',
        sourceType: 'scim',
        domain: 'example.edu',
        subjectId: 'subject-1',
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects raw identifiers in assignment conditions and entitlement values', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createProvisioningAssignmentRule('tenant_a', {
        ruleType: 'email_exact_match',
        targetType: 'group',
        targetId: 'group-1',
        condition: {
          claims: {
            email: 'person@example.edu',
          },
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    await expect(
      repository.grantEntitlement('tenant_a', {
        subjectId: 'subject-1',
        entitlementType: 'permission',
        entitlementKey: 'profile:read',
        value: {
          email: 'person@example.edu',
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('answers 409 (not 500) when the shared writer refuses a rule membership for an under-tier role', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'assignment-rule-1',
          target_type: 'group',
          target_id: 'group-1',
          condition_json: JSON.stringify({ eventTypes: ['jit'] }),
          priority: 10,
        },
        null,
      ],
      // The group definition, then a role it carries: tier 1 holding `*` (below its tier).
      queryRowSets: [
        [{ id: 'group-1', parent_group_id: null, lifecycle_state: 'active' }],
        [{ grant_tier: 1, permissions_json: '["*"]' }],
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.evaluateProvisioningAssignmentRule('tenant_a', 'assignment-rule-1', {
        eventType: 'jit',
        subjectId: 'subject-1',
      })
    ).rejects.toMatchObject({ status: 409, code: 'role_grant_tier_below_wildcard' });
    expect(adapter.queries.map((item) => item.sql)).not.toContainEqual(
      expect.stringContaining('INSERT INTO group_memberships')
    );
  });

  it('creates domain group rules that can match later source contexts by domain hash', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'assignment-rule-1',
          target_type: 'group',
          target_id: 'group-1',
          condition_json: JSON.stringify({
            claims: {
              domainHash: 'blind-domain-hash',
            },
          }),
          priority: 10,
        },
        // The membership the batch's insert made, read back (the adapter has no batchWithResults).
        { id: 'membership-1', updated_at: 1 },
        null,
      ],
      // The subject has no inactive membership: the reactivation changes no row.
      rowsAffectedFor: (sql) =>
        sql.trimStart().startsWith('UPDATE group_memberships') ? 0 : undefined,
      // The group definition and the roles it carries (none below their wildcard tier).
      queryRowSets: [[{ id: 'group-1', parent_group_id: null, lifecycle_state: 'active' }], []],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.evaluateProvisioningAssignmentRule('tenant_a', 'assignment-rule-1', {
        eventType: 'jit',
        sourceType: 'scim',
        subjectId: 'subject-1',
        claims: {
          domainHash: 'blind-domain-hash',
        },
      })
    ).resolves.toMatchObject({
      matched: true,
      outcome: 'assigned',
      targetType: 'group',
      targetId: 'group-1',
    });
  });

  it('delegates account signals to the explicitly separated suspension service', async () => {
    const adapter = createAdapter({});
    const record = vi.fn(async () => ({
      signalEventId: 'event-1',
      decision: 'suspend_account' as const,
      reasonCodes: [],
    }));
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000, undefined, {
      record,
    });
    const input = {
      sourceType: 'scim',
      sourceId: 'directory-1',
      sourceEventId: 'event-1',
      signalType: 'scim_active_false' as const,
      accountId: 'account-1',
      targetType: 'account' as const,
      targetId: 'account-1',
    };
    await expect(
      repository.recordExternalLifecycleSignal('tenant_a', input)
    ).resolves.toMatchObject({ decision: 'suspend_account' });
    expect(record).toHaveBeenCalledWith(
      'tenant_a',
      input,
      expect.stringMatching(/^[a-f0-9]{64}$/u)
    );
    expect(adapter.executes).toHaveLength(0);
  });

  it('refuses account signals without the explicitly configured owner/metadata service', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    await expect(
      repository.recordExternalLifecycleSignal('tenant_a', {
        sourceType: 'scim',
        sourceId: 'directory-1',
        sourceEventId: 'event-1',
        signalType: 'scim_active_false',
        targetType: 'account',
        targetId: 'account-1',
      })
    ).rejects.toThrow('lifecycle_signal_account_service_unavailable');
    expect(adapter.executes).toHaveLength(0);
  });

  it('routes protected SCIM group removal, CSV diff, and claim disappearance to review instead of silent revoke', async () => {
    for (const signalType of [
      'scim_group_removed',
      'csv_diff_removed',
      'claim_disappeared',
    ] as const) {
      const adapter = createAdapter({
        queryOneRows: [null],
      });
      const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

      const result = await repository.recordExternalLifecycleSignal('tenant_a', {
        sourceType: signalType.startsWith('scim') ? 'scim' : 'csv',
        sourceId: 'source-1',
        sourceEventId: `${signalType}-source-event`,
        signalType,
        subjectId: 'subject-1',
        targetType: signalType === 'scim_group_removed' ? 'group_membership' : 'entitlement',
        targetId: 'assignment-1',
        ownership: {
          assignmentType: signalType === 'scim_group_removed' ? 'group_membership' : 'entitlement',
          assignmentId: 'assignment-1',
          ownershipPolicy: 'manual',
          revokePolicy: 'auto',
          protectedUntil: 2000,
        },
      });

      expect(result.decision).toBe('review');
      expect(logCalls.publication.mock.calls.at(-1)?.[2]).toMatchObject({
        sourceDataset: 'core.core_audit_events',
        row: { result: 'review' },
      });
      expect(adapter.executes.map((item) => item.sql).join('\n')).not.toContain(
        'SET lifecycle_state = ?'
      );
      expect(adapter.executes.map((item) => item.sql)).toEqual([
        expect.stringContaining('INSERT INTO external_lifecycle_signals'),
        expect.stringContaining('UPDATE external_lifecycle_signals'),
      ]);
    }
  });

  it('applies source-owned auto revocation for entitlement lifecycle signals', async () => {
    const adapter = createAdapter({
      queryOneRows: [null],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const result = await repository.recordExternalLifecycleSignal('tenant_a', {
      sourceType: 'csv',
      sourceId: 'directory-export',
      sourceEventId: 'event-1',
      signalType: 'csv_diff_removed',
      subjectId: 'subject-1',
      targetType: 'entitlement',
      targetId: 'entitlement-1',
      ownership: {
        assignmentType: 'entitlement',
        assignmentId: 'entitlement-1',
        ownershipPolicy: 'source_owned',
        revokePolicy: 'auto',
      },
    });

    expect(result).toMatchObject({
      decision: 'revoke',
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO external_lifecycle_signals'),
      expect.stringContaining('UPDATE resource_permissions'),
      expect.stringContaining('UPDATE external_lifecycle_signals'),
    ]);
  });

  it('does not duplicate lifecycle signal decisions or revocation side effects for retries', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'signal-event-1',
          processing_state: 'processed',
          decision: 'review',
          reason_codes_json: JSON.stringify([
            'lifecycle_signal.scim_group_removed',
            'provisioning.revocation.review_required',
          ]),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.recordExternalLifecycleSignal('tenant_a', {
        sourceType: 'scim',
        sourceId: 'directory-1',
        sourceEventId: 'event-1',
        signalType: 'scim_group_removed',
        subjectId: 'subject-1',
        targetType: 'group_membership',
        targetId: 'membership-1',
      })
    ).resolves.toMatchObject({
      signalEventId: 'signal-event-1',
      decision: 'review',
      idempotent: true,
      reasonCodes: [
        'lifecycle_signal.scim_group_removed',
        'provisioning.revocation.review_required',
      ],
    });
    expect(adapter.executes).toHaveLength(0);
  });
});

describe('IdentityMappingControlPlaneRepository federation trust and key lifecycle operations', () => {
  it('creates key registries with external material references only', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createKeyRegistry('tenant_a', {
        keyPurpose: 'blind_index',
        scope: { table: 'contact_points', field: 'normalized_hash' },
        algorithm: 'hmac-sha256',
        backendType: 'wrangler_secret',
        materialRef: 'wrangler-secret:CONTACT_BLIND_INDEX_KEY_V1',
        materialMetadata: { rotationWindowDays: 30 },
        actorId: 'admin-1',
      })
    ).resolves.toMatchObject({
      tenantId: 'tenant_a',
      keyPurpose: 'blind_index',
      status: 'active',
    });
    expect(logCalls.prepare.mock.calls.at(-1)?.[2]).toMatchObject({
      sourceDataset: 'admin.key_access_events',
      row: { access_type: 'registry.create' },
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO secret_key_vault'),
      expect.stringContaining('INSERT INTO secret_key_vault'),
    ]);
    expect(adapter.executes[1].params[7]).toBe('wrangler-secret:CONTACT_BLIND_INDEX_KEY_V1');
    expect(JSON.parse(String(adapter.executes[1].params[9]))).toEqual([
      expect.objectContaining({
        material_ref: 'wrangler-secret:CONTACT_BLIND_INDEX_KEY_V1',
      }),
    ]);
  });

  it('lists key registry metadata without material references', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'key-registry-1',
          key_purpose: 'blind_index',
          scope_json: JSON.stringify({ table: 'contact_points' }),
          active_version_id: 'key-version-1',
          status: 'active',
          created_at: 1000,
          updated_at: 1100,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(repository.listKeyRegistries('tenant_a')).resolves.toEqual([
      {
        id: 'key-registry-1',
        tenantId: 'tenant_a',
        keyPurpose: 'blind_index',
        scope: { table: 'contact_points' },
        activeVersionId: 'key-version-1',
        status: 'active',
        createdAt: 1000,
        updatedAt: 1100,
      },
    ]);
  });

  it('rejects inline private key material for key lifecycle references', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createKeyRegistry('tenant_a', {
        keyPurpose: 'signing',
        scope: { surface: 'saml' },
        algorithm: 'rsa-pss-sha256',
        backendType: 'inline',
        materialRef: '-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----',
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rotates key registries and queues resumable rewrap and blind-index jobs', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ active_version_id: 'key-version-1' }, { version: 1 }],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.rotateKeyRegistry('tenant_a', 'key-registry-1', {
        algorithm: 'hmac-sha256',
        backendType: 'wrangler_secret',
        materialRef: 'wrangler-secret:CONTACT_BLIND_INDEX_KEY_V2',
        jobMode: 'both',
        artifactScope: { tables: ['contact_points', 'identity_binding_lookup_indexes'] },
        actorId: 'admin-1',
      })
    ).resolves.toMatchObject({
      keyRegistryId: 'key-registry-1',
      version: 2,
      jobs: [{ type: 'rewrap' }, { type: 'blind_index_rotation' }],
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO secret_key_vault'),
      expect.stringContaining('UPDATE secret_key_vault'),
      expect.stringContaining('UPDATE secret_key_vault'),
      expect.stringContaining('INSERT INTO admin_jobs'),
      expect.stringContaining('INSERT INTO admin_jobs'),
    ]);
    expect(String(adapter.executes[4].params[5])).toContain('dual_read');
  });

  it('creates normalized SAML federation trust sources with anchors and scope bindings', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'edugain-pilot',
        displayName: 'eduGAIN pilot',
        lifecycleState: 'active',
        protocolPayload: {
          metadataUrl: 'https://metadata.example.test/federation.xml',
          metadataUrlPatterns: ['https://metadata.example.test/*.xml'],
          policy: 'strict',
          polling: { mode: 'automatic', intervalSeconds: 21_600 },
          runtimeResolution: {
            mode: 'automatic',
            roles: ['saml_sp'],
            priority: 10,
            spFieldMappingSetId: 'mapping-sp',
            defaultAttributePresetId: 'basic.v1',
            entityCategoryPolicy: {
              defaultDecision: 'deny',
              rules: [
                {
                  entityCategory: 'http://refeds.org/category/research-and-scholarship',
                  decision: 'allow',
                  attributePresetId: 'research_federation.v1',
                },
              ],
            },
          },
        },
        anchors: [
          {
            anchorType: 'x509_sha256',
            anchorHash: 'sha256:abc',
            anchorRef: 'cert-1',
          },
        ],
        scopeBindings: [{ scopeType: 'tenant', scopeId: 'tenant_a' }],
      })
    ).resolves.toMatchObject({
      tenantId: 'tenant_a',
      sourceType: 'saml_aggregate',
      sourceKey: 'edugain-pilot',
      lifecycleState: 'active',
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO federation_trust_sources'),
    ]);
    expect(String(adapter.executes[0].params[8])).toContain('x509_sha256');
    expect(String(adapter.executes[0].params[9])).toContain('tenant_a');
    expect(String(adapter.executes[0].params[10])).toContain('sourceKey');
  });

  it('removes aggregate runtime entities before deleting their trust source', async () => {
    const adapter = createAdapter({ queryOneRows: [{ id: 'trust-source-1' }] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.deleteFederationTrustSource('tenant_a', 'trust-source-1')
    ).resolves.toEqual({ success: true });

    const statements = adapter.executes.map((item) => item.sql);
    const runtimeIndex = statements.findIndex((sql) =>
      sql.includes('DELETE FROM federation_saml_runtime_entities')
    );
    const sourceIndex = statements.findIndex((sql) =>
      sql.includes('DELETE FROM federation_trust_sources')
    );
    expect(
      statements.some(
        (sql) =>
          sql.includes('DELETE FROM admin_jobs') &&
          sql.includes("job_type = 'federation_metadata_refresh'")
      )
    ).toBe(true);
    // The import events are log rows: they stay and leave with the D1 log retention.
    expect(
      statements.some((sql) => sql.includes('DELETE FROM federation_selected_entity_import_events'))
    ).toBe(false);
    expect(
      statements.some(
        (sql) =>
          sql.includes('DELETE FROM admin_audit_log') &&
          sql.includes("event_kind = 'federation_validation'")
      )
    ).toBe(true);
    expect(runtimeIndex).toBeGreaterThanOrEqual(0);
    expect(sourceIndex).toBeGreaterThan(runtimeIndex);
  });

  it('does not delete federation state while a metadata refresh lease is active', async () => {
    const adapter = createAdapter({ queryOneRows: [{ id: 'trust-source-1' }] });
    const originalExecute = adapter.execute.bind(adapter);
    adapter.execute = async (sql, params = []) => {
      if (sql.includes("SET lifecycle_state = 'retired'")) {
        adapter.executes.push({ sql, params });
        return { rowsAffected: 0, success: true };
      }
      return originalExecute(sql, params);
    };
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1_000);

    await expect(
      repository.deleteFederationTrustSource('tenant_a', 'trust-source-1')
    ).rejects.toMatchObject({ status: 409 });
    expect(adapter.executes).toHaveLength(1);
    expect(adapter.executes[0]?.sql).toContain('refresh_operation_expires_at');
  });

  it('runs the step-up hook after validation and writes nothing when it refuses', async () => {
    const refusing = vi.fn(async () => {
      throw new Error('refused');
    });

    // Update: validated and checked against the stored revision, then the hook, then the write.
    const updateAdapter = createAdapter({
      queryOneRows: [{ updated_at: 999, snapshot_hash: 'old-snapshot' }],
    });
    await expect(
      new IdentityMappingControlPlaneRepository(
        updateAdapter,
        () => 1000
      ).updateFederationTrustSource(
        'tenant_a',
        'trust-source-1',
        {
          expectedUpdatedAt: 999,
          sourceType: 'saml_aggregate',
          sourceKey: 'research-federation',
          displayName: 'Research Federation',
          lifecycleState: 'active',
          anchors: [],
          scopeBindings: [],
        },
        refusing
      )
    ).rejects.toThrow('refused');
    expect(updateAdapter.executes).toHaveLength(0);

    // Delete: the source must exist before the hook runs.
    const deleteAdapter = createAdapter({ queryOneRows: [{ id: 'trust-source-1' }] });
    await expect(
      new IdentityMappingControlPlaneRepository(
        deleteAdapter,
        () => 1000
      ).deleteFederationTrustSource('tenant_a', 'trust-source-1', refusing)
    ).rejects.toThrow('refused');
    expect(deleteAdapter.executes).toHaveLength(0);

    // An invalid request never reaches the hook.
    refusing.mockClear();
    await expect(
      new IdentityMappingControlPlaneRepository(
        createAdapter({}),
        () => 1000
      ).createFederationTrustSource(
        'tenant_a',
        { sourceType: 'unsupported', sourceKey: 'x', displayName: 'X' } as never,
        refusing
      )
    ).rejects.toMatchObject({ status: 400 });
    // Nor does one whose anchors or scope bindings are incomplete.
    for (const extra of [{ anchors: [{}] }, { scopeBindings: [{}] }]) {
      await expect(
        new IdentityMappingControlPlaneRepository(
          createAdapter({}),
          () => 1000
        ).createFederationTrustSource(
          'tenant_a',
          {
            sourceType: 'saml_aggregate',
            sourceKey: 'research-federation',
            displayName: 'Research Federation',
            ...extra,
          } as never,
          refusing
        )
      ).rejects.toMatchObject({ status: 400 });
    }
    expect(refusing).not.toHaveBeenCalled();
  });

  it('invalidates aggregate runtime entities when the trust context changes', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ updated_at: 999, snapshot_hash: 'old-snapshot' }],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await repository.updateFederationTrustSource('tenant_a', 'trust-source-1', {
      expectedUpdatedAt: 999,
      sourceType: 'saml_aggregate',
      sourceKey: 'research-federation',
      displayName: 'Research Federation',
      lifecycleState: 'active',
      protocolPayload: {
        metadataUrl: 'https://metadata.example.test/federation.xml',
        polling: { mode: 'automatic', intervalSeconds: 21_600 },
        runtimeResolution: { mode: 'inventory_only', roles: [] },
      },
      anchors: [],
      scopeBindings: [],
    });

    expect(
      adapter.executes.some((item) =>
        item.sql.includes('DELETE FROM federation_saml_runtime_entities')
      )
    ).toBe(true);
  });

  it('requires the source revision before replacing federation trust state', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1_000);

    await expect(
      repository.updateFederationTrustSource('tenant_a', 'trust-source-1', {
        sourceType: 'saml_aggregate',
        sourceKey: 'research-federation',
        displayName: 'Research Federation',
        anchors: [],
        scopeBindings: [],
      } as never)
    ).rejects.toMatchObject({ status: 400 });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects a stale federation trust source update before writing dependent state', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ updated_at: 2_000, snapshot_hash: 'current-snapshot' }],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 3_000);

    await expect(
      repository.updateFederationTrustSource('tenant_a', 'trust-source-1', {
        expectedUpdatedAt: 1_999,
        sourceType: 'saml_aggregate',
        sourceKey: 'research-federation',
        displayName: 'Research Federation',
        anchors: [],
        scopeBindings: [],
      })
    ).rejects.toMatchObject({ status: 409 });
    expect(adapter.executes).toHaveLength(0);
  });

  it('stops before dependent federation writes when the source CAS loses', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ updated_at: 2_000, snapshot_hash: 'current-snapshot' }],
    });
    const originalExecute = adapter.execute.bind(adapter);
    adapter.execute = async (sql, params = []) => {
      if (sql.includes('UPDATE federation_trust_sources')) {
        adapter.executes.push({ sql, params });
        return { rowsAffected: 0, success: true };
      }
      return originalExecute(sql, params);
    };
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 3_000);

    await expect(
      repository.updateFederationTrustSource('tenant_a', 'trust-source-1', {
        expectedUpdatedAt: 2_000,
        sourceType: 'saml_aggregate',
        sourceKey: 'research-federation',
        displayName: 'Research Federation',
        anchors: [],
        scopeBindings: [],
      })
    ).rejects.toMatchObject({ status: 409 });
    expect(adapter.executes).toHaveLength(1);
    expect(adapter.executes[0]?.sql).toContain('updated_at = ?');
  });

  it('keeps the trust generation for display and polling-state-only source edits', async () => {
    const createAdapterInstance = createAdapter({});
    const createRepository = new IdentityMappingControlPlaneRepository(
      createAdapterInstance,
      () => 1_000
    );
    const created = await createRepository.createFederationTrustSource('tenant_a', {
      sourceType: 'saml_aggregate',
      sourceKey: 'research-federation',
      displayName: 'Old display name',
      lifecycleState: 'active',
      protocolPayload: {
        description: 'Old description',
        metadataUrl: 'https://metadata.example.test/federation.xml',
        polling: {
          mode: 'automatic',
          intervalSeconds: 21_600,
          etag: 'old-etag',
          lastSuccessAt: 500,
        },
        runtimeResolution: { mode: 'inventory_only', roles: [] },
        certificates: [
          {
            id: 'certificate-old-id',
            name: 'Old label',
            certificate: 'CERTIFICATE',
            fingerprintSha256: 'sha256:abc',
            createdAt: 1,
          },
        ],
      },
      anchors: [
        {
          anchorType: 'x509_sha256',
          anchorHash: 'sha256:abc',
          anchorRef: 'certificate-old-id',
        },
      ],
      scopeBindings: [{ scopeType: 'tenant', priority: 0 }],
    });

    const adapter = createAdapter({
      queryOneRows: [
        {
          updated_at: 1_000,
          active_snapshot_hash: created.snapshotHash,
          snapshots_json:
            typeof createAdapterInstance.executes[0]?.params[10] === 'string'
              ? createAdapterInstance.executes[0].params[10]
              : '[]',
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 2_000);
    const updated = await repository.updateFederationTrustSource('tenant_a', 'trust-source-1', {
      expectedUpdatedAt: 1_000,
      sourceType: 'saml_aggregate',
      sourceKey: 'research-federation',
      displayName: 'New display name',
      lifecycleState: 'active',
      protocolPayload: {
        description: 'New description',
        metadataUrl: 'https://metadata.example.test/federation.xml',
        polling: {
          mode: 'automatic',
          intervalSeconds: 21_600,
          etag: 'client-replayed-etag',
          lastSuccessAt: 1_500,
        },
        runtimeResolution: { mode: 'inventory_only', roles: [] },
        certificates: [
          {
            id: 'certificate-new-id',
            name: 'New label',
            certificate: 'CERTIFICATE',
            fingerprintSha256: 'sha256:abc',
            createdAt: 2,
          },
        ],
      },
      anchors: [
        {
          anchorType: 'x509_sha256',
          anchorHash: 'sha256:abc',
          anchorRef: 'certificate-new-id',
        },
      ],
      scopeBindings: [{ scopeType: 'tenant', priority: 0 }],
    });

    expect(updated.snapshotHash).toBe(created.snapshotHash);
    expect(updated.updatedAt).toBe(2_000);
    expect(
      adapter.executes.some((item) =>
        item.sql.includes('DELETE FROM federation_saml_runtime_entities')
      )
    ).toBe(false);
    const sourceUpdate = adapter.executes.find((item) =>
      item.sql.includes('UPDATE federation_trust_sources')
    );
    const persistedSnapshots = JSON.parse(String(sourceUpdate?.params[9])) as Array<{
      lifecycle_state: string;
      snapshot_hash: string;
    }>;
    expect(persistedSnapshots.map((item) => item.lifecycle_state)).toEqual(['retired', 'active']);
    const persistedPayload = JSON.parse(String(sourceUpdate?.params[4])) as {
      polling: Record<string, unknown>;
    };
    expect(persistedPayload.polling).toEqual({
      mode: 'automatic',
      intervalSeconds: 21_600,
      consecutiveFailures: 0,
      sourceState: 'stale',
    });
  });

  it('rejects unsafe URLs and invalid polling intervals for SAML federation sources', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'unsafe-source',
        displayName: 'Unsafe source',
        protocolPayload: {
          metadataUrl: 'http://127.0.0.1/metadata.xml',
          polling: { mode: 'automatic', intervalSeconds: 21_600 },
        },
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'unsafe-query-pattern-source',
        displayName: 'Unsafe query pattern source',
        protocolPayload: {
          metadataUrlPatterns: ['https://127.0.0.1/metadata.xml?feed=research'],
          polling: { mode: 'automatic', intervalSeconds: 21_600 },
        },
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'unsafe-exact-pattern-source',
        displayName: 'Unsafe exact pattern source',
        protocolPayload: {
          metadataUrlPatterns: ['https://127.0.0.1/metadata.xml'],
          polling: { mode: 'automatic', intervalSeconds: 21_600 },
        },
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'too-fast-source',
        displayName: 'Too fast source',
        protocolPayload: {
          metadataUrl: 'https://metadata.example.test/federation.xml',
          polling: { mode: 'automatic', intervalSeconds: 60 },
        },
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'missing-url-source',
        displayName: 'Missing URL source',
        protocolPayload: {
          metadataUrlPatterns: ['https://metadata.example.test/*'],
          polling: { mode: 'automatic', intervalSeconds: 21_600 },
        },
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'missing-mapping-source',
        displayName: 'Missing mapping source',
        protocolPayload: {
          metadataUrl: 'https://metadata.example.test/federation.xml',
          runtimeResolution: {
            mode: 'automatic',
            roles: ['saml_idp'],
          },
        },
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(adapter.executes).toHaveLength(0);
  });

  it('accepts an exact legacy metadata URL pattern containing a query string', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'query-url-source',
        displayName: 'Query URL source',
        protocolPayload: {
          metadataUrlPatterns: ['https://metadata.example.test/federation.xml?feed=research'],
          polling: { mode: 'automatic', intervalSeconds: 21_600 },
        },
      })
    ).resolves.toMatchObject({ sourceKey: 'query-url-source' });
  });

  it('rejects duplicate Entity Category policy rules', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'duplicate-category-source',
        displayName: 'Duplicate category source',
        protocolPayload: {
          metadataUrl: 'https://metadata.example.test/federation.xml',
          runtimeResolution: {
            mode: 'automatic',
            roles: ['saml_sp'],
            spFieldMappingSetId: 'mapping-sp',
            entityCategoryPolicy: {
              defaultDecision: 'deny',
              rules: [
                {
                  entityCategory: 'http://refeds.org/category/research-and-scholarship',
                  decision: 'allow',
                },
                {
                  entityCategory: ' http://refeds.org/category/research-and-scholarship ',
                  decision: 'deny',
                },
              ],
            },
          },
        },
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects unsupported federation trust source lifecycle states', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createFederationTrustSource('tenant_a', {
        sourceType: 'saml_aggregate',
        sourceKey: 'edugain-pilot',
        displayName: 'eduGAIN pilot',
        lifecycleState: 'deleted' as never,
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('lists normalized federation trust source metadata for Admin UI migration', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'trust-source-1',
          source_type: 'saml_aggregate',
          source_key: 'legacy-saml-profile:profile-1',
          display_name: 'Legacy Federation',
          lifecycle_state: 'active',
          protocol_payload_json: JSON.stringify({ policy: 'strict' }),
          created_at: 1000,
          updated_at: 1100,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(repository.listFederationTrustSources('tenant_a')).resolves.toEqual([
      {
        id: 'trust-source-1',
        tenantId: 'tenant_a',
        sourceType: 'saml_aggregate',
        sourceKey: 'legacy-saml-profile:profile-1',
        displayName: 'Legacy Federation',
        lifecycleState: 'active',
        protocolPayload: { policy: 'strict' },
        createdAt: 1000,
        updatedAt: 1100,
        status: expect.objectContaining({
          sourceState: 'unknown',
          entityCount: 0,
          excludedCount: 0,
          idpSelection: { mode: 'authrim_search' },
          lastVerification: null,
        }),
      },
    ]);
  });

  it('registers federation metadata documents with validation and entity summaries', async () => {
    const adapter = createAdapter({ queryOneRows: [{ id: 'trust-source-1' }] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.registerFederationMetadataDocument('tenant_a', {
        trustSourceId: 'trust-source-1',
        documentType: 'saml_aggregate',
        sourceUrl: 'https://metadata.example.test/aggregate.xml',
        documentHash: 'sha256:metadata',
        documentRef: 'r2://metadata/aggregate.xml',
        validationState: 'valid',
        entitySummaries: [
          {
            entityId: 'https://sp.example.test/sp',
            entityRole: 'sp',
            displayName: 'Example SP',
            summary: { requestedAttributes: ['mail'] },
          },
        ],
      })
    ).resolves.toMatchObject({
      trustSourceId: 'trust-source-1',
      validationState: 'valid',
    });
    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('UPDATE federation_trust_sources'),
      expect.stringContaining('INSERT INTO admin_audit_log'),
      expect.stringContaining('INSERT INTO federation_saml_runtime_entities'),
    ]);
    expect(String(adapter.executes[2].params[7])).toContain('requestedAttributes');
  });

  it('rejects the document type reserved for managed SAML runtime snapshots', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.registerFederationMetadataDocument('tenant_a', {
        trustSourceId: 'trust-source-1',
        documentType: 'saml_aggregate_runtime_snapshot',
        documentHash: 'sha256:metadata',
        validationState: 'valid',
      })
    ).rejects.toMatchObject({ status: 400, code: 'invalid_request' });
    expect(adapter.executes).toHaveLength(0);
  });

  it('lists federation metadata documents with normalized entity summaries', async () => {
    const adapter = createAdapter({
      queryOneRows: [
        {
          id: 'trust-source-1',
          metadata_documents_json: JSON.stringify([
            {
              id: 'metadata-document-1',
              trust_source_id: 'trust-source-1',
              document_type: 'saml_aggregate',
              source_url: 'https://metadata.example.test/aggregate.xml',
              document_hash: 'sha256:metadata',
              document_ref: 'r2://metadata/aggregate.xml',
              fetched_at: 1000,
              validated_at: 1100,
              validation_state: 'valid',
              created_at: 1000,
              updated_at: 1100,
            },
          ]),
        },
      ],
      queryRows: [
        {
          metadata_document_id: 'metadata-document-1',
          entity_summary_id: 'entity-summary-1',
          entity_id: 'https://sp.example.test/sp',
          entity_role: 'sp',
          display_name: 'Example SP',
          summary_json: JSON.stringify({ requestedAttributes: ['mail'] }),
        },
        {
          metadata_document_id: 'metadata-document-1',
          entity_summary_id: 'entity-summary-2',
          entity_id: 'https://idp.example.test/idp',
          entity_role: 'idp',
          display_name: 'Example IdP',
          summary_json: null,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.listFederationMetadataDocuments('tenant_a', 'trust-source-1')
    ).resolves.toEqual([
      {
        id: 'metadata-document-1',
        tenantId: 'tenant_a',
        trustSourceId: 'trust-source-1',
        documentType: 'saml_aggregate',
        sourceUrl: 'https://metadata.example.test/aggregate.xml',
        documentHash: 'sha256:metadata',
        documentRef: 'r2://metadata/aggregate.xml',
        fetchedAt: 1000,
        validatedAt: 1100,
        validationState: 'valid',
        createdAt: 1000,
        updatedAt: 1100,
        entitySummaries: [
          {
            id: 'entity-summary-1',
            entityId: 'https://sp.example.test/sp',
            entityRole: 'sp',
            displayName: 'Example SP',
            summary: { requestedAttributes: ['mail'] },
          },
          {
            id: 'entity-summary-2',
            entityId: 'https://idp.example.test/idp',
            entityRole: 'idp',
            displayName: 'Example IdP',
            summary: null,
          },
        ],
      },
    ]);
    expect(adapter.queries[0].sql).toContain('FROM federation_saml_runtime_entities');
  });

  it('rejects federation metadata documents for unknown trust sources', async () => {
    const adapter = createAdapter({ queryOneRows: [null] });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.registerFederationMetadataDocument('tenant_a', {
        trustSourceId: 'missing-source',
        documentType: 'saml_aggregate',
        documentHash: 'sha256:metadata',
      })
    ).rejects.toMatchObject({
      status: 404,
      code: 'not_found',
    });
    expect(adapter.executes).toHaveLength(0);
  });

  it('records key access only for existing tenant-scoped registries and versions', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ id: 'key-registry-1' }, { id: 'key-version-1' }],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.recordKeyAccess('tenant_a', 'key-registry-1', {
        keyVersionId: 'key-version-1',
        accessType: 'material.sign',
        outcome: 'success',
        actorId: 'admin-1',
      })
    ).resolves.toEqual({ keyRegistryId: 'key-registry-1', recorded: true });
    expect(adapter.executes.map((item) => item.sql)).toEqual([]);
  });

  it('rejects unsupported key access event values before writing audit rows', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.recordKeyAccess('tenant_a', 'key-registry-1', {
        accessType: 'arbitrary.event',
        outcome: 'success',
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });
});

describe('IdentityMappingControlPlaneRepository schema and template catalogs', () => {
  it('stores protocol schemas, external schemas, and mapping templates', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await repository.createProtocolSchema('tenant_a', {
      protocol: 'scim',
      schemaKey: 'User',
      schemaVersion: '2.0',
      schema: { attributes: [{ name: 'userName', type: 'string' }] },
    });
    await repository.importExternalSchema('tenant_a', {
      sourceType: 'saml',
      sourceId: 'idp-1',
      schemaKey: 'attributes',
      schema: { attributes: [{ name: 'mail' }] },
    });
    await repository.createMappingTemplate('tenant_a', {
      templateKey: 'csv-basic',
      displayName: 'CSV Basic',
      template: { rules: [{ from: 'email', to: 'authrim.profile.email' }] },
    });

    expect(adapter.executes.map((item) => item.sql)).toEqual([
      expect.stringContaining('INSERT INTO schema_catalogs'),
      expect.stringContaining('INSERT INTO schema_catalogs'),
      expect.stringContaining('INSERT INTO field_mapping_sets'),
    ]);
    expect(String(adapter.executes[0].params[5])).toBe(
      '{"attributes":[{"name":"userName","type":"string"}]}'
    );
  });

  it("shares only the default tenant's non-tenant templates with other tenants", async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await repository.listMappingTemplates('tenant_a');

    const { sql, params } = adapter.queries[0];
    expect(sql).toContain("tenant_id = ? OR (tenant_id = ? AND template_scope <> 'tenant')");
    expect(params).toEqual(['tenant_a', 'default']);
  });

  it('rejects a template scope that is not a string', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.createMappingTemplate('default', {
        templateKey: 'shared',
        displayName: 'Shared',
        template: {},
        templateScope: 1 as unknown as string,
      })
    ).rejects.toThrow();
    expect(adapter.executes).toHaveLength(0);
  });

  it('rejects oversized imported schema catalogs before persistence', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    await expect(
      repository.importExternalSchema('tenant_a', {
        sourceType: 'saml',
        sourceId: 'idp-1',
        schemaKey: 'attributes',
        schema: {
          attributes: [{ name: 'mail', description: 'x'.repeat(4097) }],
        },
      })
    ).rejects.toMatchObject({
      status: 400,
      code: 'invalid_request',
    });
    expect(adapter.executes).toHaveLength(0);
  });
});

describe('identity mapping control plane Admin API handlers', () => {
  it('lists field mapping sets through the Admin API response shape', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'policy_1',
          tenant_id: 'tenant_a',
          field_mapping_key: 'default',
          display_name: 'Default field mapping set',
          description: null,
          owner_scope_type: 'tenant',
          owner_scope_id: null,
          lifecycle_state: 'draft',
          created_at: 1000,
          updated_at: 1000,
        },
      ],
    });
    const app = createIdentityMappingApiApp(adapter);
    app.get(
      '/api/admin/identity-mapping/field-mapping-sets',
      adminIdentityFieldMappingSetsListHandler
    );

    const response = await app.request(
      '/api/admin/identity-mapping/field-mapping-sets',
      { headers: { 'X-Tenant-Id': 'tenant_a' } },
      { DB_ADMIN: adapter } as unknown as Env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      fieldMappingSets: [
        {
          id: 'policy_1',
          tenantId: 'tenant_a',
          owner: 'tenant',
          fieldMappingKey: 'default',
          displayName: 'Default field mapping set',
          description: null,
          lifecycleState: 'draft',
          createdAt: 1000,
          updatedAt: 1000,
        },
      ],
    });
  });

  it('lists protocol schemas through the Admin API response shape', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'protocol_schema_1',
          tenant_id: 'tenant_a',
          protocol: 'scim',
          schema_key: 'User',
          schema_version: '2.0',
          schema_json: '{"attributes":[{"name":"userName"}]}',
          lifecycle_state: 'active',
          created_at: 1000,
          updated_at: 1000,
        },
      ],
    });
    const app = createIdentityMappingApiApp(adapter);
    app.get(
      '/api/admin/identity-mapping/protocol-schemas',
      adminIdentityMappingProtocolSchemasListHandler
    );

    const response = await app.request(
      '/api/admin/identity-mapping/protocol-schemas',
      { headers: { 'X-Tenant-Id': 'tenant_a' } },
      { DB_ADMIN: adapter } as unknown as Env
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as { protocolSchemas: Array<Record<string, unknown>> };
    expect(body.protocolSchemas).toEqual([
      expect.objectContaining({
        id: 'protocol_schema_1',
        tenantId: 'tenant_a',
        protocol: 'scim',
        schemaKey: 'User',
        schemaVersion: '2.0',
        schema: { attributes: [{ name: 'userName' }] },
        lifecycleState: 'active',
      }),
    ]);
  });

  it('rejects tenant admins creating platform-scoped destination profiles', async () => {
    const adapter = createAdapter({});
    const app = createIdentityMappingApiApp(adapter);
    app.use('*', async (c, next) => {
      (c as unknown as { set(key: string, value: unknown): void }).set('tenantId', 'tenant_a');
      (c as unknown as { set(key: string, value: unknown): void }).set('adminAuth', {
        roles: ['ar_tenant_admin'],
        is_platform_admin: false,
      });
      await next();
    });
    app.post(
      '/api/admin/identity-mapping/destination-profiles',
      adminIdentityMappingDestinationProfileCreateHandler
    );

    const response = await app.request(
      '/api/admin/identity-mapping/destination-profiles',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Tenant-Id': 'tenant_a',
          'Idempotency-Key': 'deny-platform-destination',
        },
        body: JSON.stringify({
          ownerScopeType: 'platform',
          destinationType: 'csv',
          profileKey: 'platform_export',
          displayName: 'Platform export',
          schema: {
            destinationType: 'csv',
            columns: [{ columnName: 'email', label: 'Email', order: 1 }],
          },
        }),
      },
      { DB_ADMIN: adapter } as unknown as Env
    );

    expect(response.status).toBe(403);
    expect(adapter.executes.map((item) => item.sql).join('\n')).not.toContain(
      'INSERT INTO mapping_profiles'
    );
  });

  it('rejects tenant admins creating platform-scoped attribute registries', async () => {
    const adapter = createAdapter({});
    const app = createIdentityMappingApiApp(adapter);
    app.use('*', async (c, next) => {
      (c as unknown as { set(key: string, value: unknown): void }).set('tenantId', 'tenant_a');
      (c as unknown as { set(key: string, value: unknown): void }).set('adminAuth', {
        roles: ['ar_tenant_admin'],
        is_platform_admin: false,
      });
      await next();
    });
    app.post(
      '/api/admin/identity-mapping/attribute-groups',
      adminIdentityMappingAttributeGroupCreateHandler
    );
    app.post(
      '/api/admin/identity-mapping/attribute-fields',
      adminIdentityMappingAttributeFieldCreateHandler
    );

    const groupResponse = await app.request(
      '/api/admin/identity-mapping/attribute-groups',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Tenant-Id': 'tenant_a',
          'Idempotency-Key': 'deny-platform-scope',
        },
        body: JSON.stringify({
          ownerScopeType: 'platform',
          protocol: 'oidc',
          groupType: 'scope',
          groupKey: 'library',
          displayName: 'Library',
          fieldKeys: ['library_card'],
        }),
      },
      { DB_ADMIN: adapter } as unknown as Env
    );
    const fieldResponse = await app.request(
      '/api/admin/identity-mapping/attribute-fields',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'X-Tenant-Id': 'tenant_a',
          'Idempotency-Key': 'deny-platform-claim',
        },
        body: JSON.stringify({
          ownerScopeType: 'platform',
          protocol: 'oidc',
          fieldKey: 'library_card',
          displayName: 'Library card',
          classification: 'pii',
          surfaces: ['userinfo'],
        }),
      },
      { DB_ADMIN: adapter } as unknown as Env
    );

    expect(groupResponse.status).toBe(403);
    expect(fieldResponse.status).toBe(403);
    const executedSql = adapter.executes.map((item) => item.sql).join('\n');
    expect(executedSql).not.toContain('INSERT INTO schema_catalogs');
    expect(executedSql).not.toContain('INSERT INTO schema_catalog_versions');
  });

  it('lists review tasks through the Admin API response shape', async () => {
    const adapter = createAdapter({
      queryRows: [
        {
          id: 'review-task-1',
          tenant_id: 'tenant_a',
          task_type: 'missing_mapping',
          subject_id: null,
          account_id: 'account-1',
          status: 'open',
          priority: 12,
          assigned_to: null,
          payload_json: JSON.stringify({
            title: 'CSV department needs target',
            source: 'CSV import profile',
            impact: 'Activation remains blocked until the target field is selected.',
          }),
          due_at: null,
          created_at: 1000,
          updated_at: 1100,
        },
      ],
    });
    const app = createIdentityMappingApiApp(adapter);
    app.use('*', async (c, next) => {
      (c as unknown as { set(key: string, value: string): void }).set('tenantId', 'tenant_a');
      await next();
    });
    app.get('/api/admin/identity-mapping/review-tasks', adminIdentityMappingReviewTasksListHandler);

    const response = await app.request(
      '/api/admin/identity-mapping/review-tasks?status=open&limit=5',
      { headers: { 'X-Tenant-Id': 'tenant_a' } },
      { DB_ADMIN: adapter } as unknown as Env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      reviewTasks: [
        {
          id: 'review-task-1',
          tenantId: 'tenant_a',
          taskType: 'missing_mapping',
          subjectId: null,
          accountId: 'account-1',
          status: 'open',
          priority: 12,
          assignedTo: null,
          payload: {
            title: 'CSV department needs target',
            source: 'CSV import profile',
            impact: 'Activation remains blocked until the target field is selected.',
          },
          dueAt: null,
          createdAt: 1000,
          updatedAt: 1100,
        },
      ],
    });
    expect(adapter.queries[0].params).toEqual(['tenant_a', 'open', 5]);
  });

  it('lists schema readiness with gate state and schema presence from sqlite metadata', async () => {
    const adapter = createAdapter({
      queryRows: [
        { name: 'field_mapping_sets' },
        { name: 'field_mapping_versions' },
        { name: 'identity_mapping_reviews' },
        { name: 'attribute_release_consents' },
      ],
    });
    const app = createIdentityMappingApiApp(adapter);
    app.use('*', async (c, next) => {
      (c as unknown as { set(key: string, value: string): void }).set('tenantId', 'tenant_a');
      await next();
    });
    app.get(
      '/api/admin/identity-mapping/schema-readiness',
      adminIdentityMappingSchemaReadinessHandler
    );

    const response = await app.request(
      '/api/admin/identity-mapping/schema-readiness',
      { headers: { 'X-Tenant-Id': 'tenant_a' } },
      { DB_ADMIN: adapter } as unknown as Env
    );

    expect(response.status).toBe(200);
    const body = (await response.json()) as {
      rows: Array<{
        id: string;
        schemaObject?: string;
        schemaPresent: boolean | null;
        gateState: string;
      }>;
      summary: { blocked: number; deferred: number; total: number };
    };
    expect(body.rows).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: 'UIM-SCH-016',
          schemaObject: 'field_mapping_sets',
          schemaPresent: true,
          gateState: 'pass',
        }),
        expect.objectContaining({
          id: 'UIM-SCH-071',
          schemaObject: 'federation_trust_sources',
          schemaPresent: false,
          gateState: 'blocked',
        }),
        expect.objectContaining({
          id: 'UIM-SCH-086',
          schemaPresent: null,
          gateState: 'deferred',
        }),
      ])
    );
    expect(body.summary.total).toBeGreaterThan(10);
    expect(body.summary.blocked).toBeGreaterThan(0);
    expect(body.summary.deferred).toBeGreaterThan(0);
  });

  it('lists federation metadata documents through the Admin API response shape', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ id: 'trust-source-1' }],
      queryRows: [
        {
          id: 'metadata-document-1',
          trust_source_id: 'trust-source-1',
          document_type: 'saml_aggregate',
          source_url: null,
          document_hash: 'sha256:metadata',
          document_ref: null,
          fetched_at: 1000,
          validated_at: 1100,
          validation_state: 'valid',
          created_at: 1000,
          updated_at: 1100,
          entity_summary_id: 'entity-summary-1',
          entity_id: 'https://sp.example.test/sp',
          entity_role: 'sp',
          display_name: 'Example SP',
          summary_json: '{}',
        },
      ],
    });
    const app = createIdentityMappingApiApp(adapter);
    app.use('*', async (c, next) => {
      (c as unknown as { set(key: string, value: string): void }).set('tenantId', 'tenant_a');
      await next();
    });
    app.get(
      '/api/admin/federation/trust-sources/:trustSourceId/metadata-documents',
      adminIdentityMappingFederationMetadataDocumentsListHandler
    );

    const response = await app.request(
      '/api/admin/federation/trust-sources/trust-source-1/metadata-documents',
      {},
      { DB_ADMIN: adapter } as unknown as Env
    );

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      federationMetadataDocuments: [
        {
          id: 'metadata-document-1',
          tenantId: 'tenant_a',
          trustSourceId: 'trust-source-1',
          validationState: 'valid',
          entitySummaries: [
            {
              id: 'entity-summary-1',
              entityId: 'https://sp.example.test/sp',
              entityRole: 'sp',
              displayName: 'Example SP',
            },
          ],
        },
      ],
    });
  });

  it('requires idempotency keys for mutation handlers', async () => {
    const adapter = createAdapter({});
    const app = createIdentityMappingApiApp(adapter);
    app.post(
      '/api/admin/identity-mapping/field-mapping-sets',
      adminIdentityFieldMappingSetCreateHandler
    );

    const response = await app.request(
      '/api/admin/identity-mapping/field-mapping-sets',
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Tenant-Id': 'tenant_a',
        },
        body: JSON.stringify({
          fieldMappingKey: 'default',
          displayName: 'Default field mapping set',
        }),
      },
      { DB_ADMIN: adapter } as unknown as Env
    );

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({
      error: 'invalid_request',
      error_description: 'Idempotency-Key header is required',
    });
    expect(adapter.executes).toHaveLength(0);
  });
});

describe('federation trust source exceptions, IdP selection and inventory reads', () => {
  const baseInput = {
    sourceType: 'saml_aggregate' as const,
    sourceKey: 'research-federation',
    displayName: 'Research Federation',
    lifecycleState: 'active' as const,
    anchors: [],
    scopeBindings: [],
  };
  const basePayload = {
    metadataUrl: 'https://metadata.example.test/federation.xml',
    polling: { mode: 'automatic', intervalSeconds: 21_600 },
    runtimeResolution: {
      mode: 'automatic',
      roles: ['saml_sp'],
      spFieldMappingSetId: 'set-sp',
    },
  };

  beforeEach(() => {
    federationSideEffects.bump.mockClear();
    federationSideEffects.audit.mockClear();
  });

  it('validates the exception list and the IdP selection', async () => {
    const repository = new IdentityMappingControlPlaneRepository(createAdapter({}), () => 1000);
    const attempt = (protocolPayload: Record<string, unknown>) =>
      repository.createFederationTrustSource('tenant_a', { ...baseInput, protocolPayload });

    await expect(
      attempt({ ...basePayload, exceptions: { excludedEntityIds: 'https://sp.example.test' } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({ ...basePayload, exceptions: { excludedEntityIds: ['https://a', ' https://a '] } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({ ...basePayload, exceptions: { excludedEntityIds: ['https://a', '   '] } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({
        ...basePayload,
        exceptions: {
          excludedEntityIds: Array.from({ length: 501 }, (_, i) => `https://sp${i}.example.test`),
        },
      })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({ ...basePayload, idpSelection: { mode: 'external_ds' } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({
        ...basePayload,
        idpSelection: { mode: 'external_ds', discoveryServiceUrl: 'http://ds.example.test/WAYF' },
      })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({
        ...basePayload,
        idpSelection: { mode: 'authrim_search', discoveryServiceUrl: 'https://ds.example.test' },
      })
    ).rejects.toMatchObject({ status: 400 });
    await expect(attempt({ ...basePayload, idpSelection: { mode: 'wayf' } })).rejects.toMatchObject(
      { status: 400 }
    );
  });

  it('validates the federation-wide required attributes (spRelease)', async () => {
    const repository = new IdentityMappingControlPlaneRepository(createAdapter({}), () => 1000);
    const attempt = (protocolPayload: Record<string, unknown>) =>
      repository.createFederationTrustSource('tenant_a', { ...baseInput, protocolPayload });

    await expect(attempt({ ...basePayload, spRelease: [] })).rejects.toMatchObject({
      status: 400,
    });
    await expect(
      attempt({ ...basePayload, spRelease: { requiredAttributes: 'urn:oid:1' } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({ ...basePayload, spRelease: { requiredAttributes: ['urn:oid:1', 7] } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({ ...basePayload, spRelease: { requiredAttributes: ['urn:oid:1', ' urn:oid:1 '] } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({ ...basePayload, spRelease: { requiredAttributes: ['urn:oid:1', '  '] } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({ ...basePayload, spRelease: { requiredAttributes: ['x'.repeat(257)] } })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({
        ...basePayload,
        spRelease: { requiredAttributes: Array.from({ length: 65 }, (_, i) => `urn:oid:${i}`) },
      })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      attempt({ ...basePayload, spRelease: { requiredAttributes: ['urn:oid:1', 'urn:oid:2'] } })
    ).resolves.toBeDefined();
  });

  it('stores spRelease trimmed, with its other keys, outside the trust context', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    const plain = await repository.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: basePayload,
    });
    const withRelease = await repository.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: {
        ...basePayload,
        spRelease: { requiredAttributes: [' urn:oid:2 ', 'urn:oid:1'], note: 'kept' },
      },
    });
    // Same trust context: which attributes every SP must receive is not a trust anchor.
    expect(withRelease.snapshotHash).toBe(plain.snapshotHash);
    const inserted = adapter.executes.filter((item) =>
      item.sql.includes('INSERT INTO federation_trust_sources')
    );
    const stored = JSON.parse(inserted[1]?.params[6] as string) as Record<string, unknown>;
    expect(stored.spRelease).toEqual({
      requiredAttributes: ['urn:oid:2', 'urn:oid:1'],
      note: 'kept',
    });
    expect(stored.runtimeResolution).not.toHaveProperty('spRequiredAttributes');

    // An empty list beside other keys stays (so the stored value can be written back as is).
    const keptEmpty = await repository.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: { ...basePayload, spRelease: { requiredAttributes: [], note: 'kept' } },
    });
    expect(keptEmpty.snapshotHash).toBe(plain.snapshotHash);
    const storedKept = JSON.parse(
      adapter.executes.filter((item) =>
        item.sql.includes('INSERT INTO federation_trust_sources')
      )[2]?.params[6] as string
    ) as Record<string, unknown>;
    expect(storedKept.spRelease).toEqual({ requiredAttributes: [], note: 'kept' });

    // An empty list alone removes the object.
    const emptied = await repository.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: { ...basePayload, spRelease: { requiredAttributes: [] } },
    });
    expect(emptied.snapshotHash).toBe(plain.snapshotHash);
    const storedEmpty = JSON.parse(
      adapter.executes.filter((item) =>
        item.sql.includes('INSERT INTO federation_trust_sources')
      )[3]?.params[6] as string
    ) as Record<string, unknown>;
    expect(storedEmpty).not.toHaveProperty('spRelease');
  });

  it('stores exceptions trimmed and de-duplicated, outside the trust context', async () => {
    const adapter = createAdapter({});
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    const plain = await repository.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: basePayload,
    });
    const withExceptions = await repository.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: {
        ...basePayload,
        exceptions: { excludedEntityIds: [' https://b.example.test ', 'https://a.example.test'] },
        idpSelection: { mode: 'external_ds', discoveryServiceUrl: 'https://ds.example.test/WAYF' },
      },
    });
    // Same trust context: exceptions and IdP selection are not trust anchors.
    expect(withExceptions.snapshotHash).toBe(plain.snapshotHash);
    const inserted = adapter.executes.filter((item) =>
      item.sql.includes('INSERT INTO federation_trust_sources')
    );
    const stored = JSON.parse(inserted[1]?.params[6] as string) as Record<string, unknown>;
    expect(stored.exceptions).toEqual({
      excludedEntityIds: ['https://b.example.test', 'https://a.example.test'],
    });
    expect(stored.idpSelection).toEqual({
      mode: 'external_ds',
      discoveryServiceUrl: 'https://ds.example.test/WAYF',
    });
  });

  it('keeps the runtime directory and fetch history when only exceptions change', async () => {
    const seed = new IdentityMappingControlPlaneRepository(createAdapter({}), () => 1000);
    const created = await seed.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: basePayload,
    });
    const storedPayload = {
      ...basePayload,
      polling: {
        ...basePayload.polling,
        lastSuccessAt: 900,
        nextRefreshAt: 22_500,
        sourceState: 'healthy',
        acceptedValidUntil: '2099-01-01T00:00:00Z',
      },
      exceptions: { excludedEntityIds: ['https://old.example.test'] },
    };
    const adapter = createAdapter({
      queryOneRows: [
        {
          updated_at: 999,
          snapshot_hash: created.snapshotHash,
          protocol_payload_json: JSON.stringify(storedPayload),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);

    const result = await repository.updateFederationTrustSource('tenant_a', 'trust-source-1', {
      ...baseInput,
      expectedUpdatedAt: 999,
      protocolPayload: {
        ...basePayload,
        exceptions: {
          excludedEntityIds: ['https://old.example.test', 'https://new.example.test'],
        },
      },
    });

    expect(result.trustContextChanged).toBe(false);
    expect(result.exceptionsChange).toEqual({ added: ['https://new.example.test'], removed: [] });
    expect(result.idpSelectionChanged).toBe(false);
    expect(
      adapter.executes.some((item) =>
        item.sql.includes('DELETE FROM federation_saml_runtime_entities')
      )
    ).toBe(false);
    const update = adapter.executes.find((item) =>
      item.sql.includes('UPDATE federation_trust_sources')
    );
    // active_metadata_document_id is kept (the CASE flag is 0) and the polling history survives.
    expect(update?.params[5]).toBe(0);
    const written = JSON.parse(update?.params[4] as string) as {
      polling: Record<string, unknown>;
    };
    expect(written.polling).toMatchObject({
      mode: 'automatic',
      intervalSeconds: 21_600,
      lastSuccessAt: 900,
      sourceState: 'healthy',
      acceptedValidUntil: '2099-01-01T00:00:00Z',
    });
  });

  it('reschedules the next fetch when the polling interval or mode changes', async () => {
    const seed = new IdentityMappingControlPlaneRepository(createAdapter({}), () => 1000);
    const created = await seed.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: basePayload,
    });
    const stored = {
      ...basePayload,
      polling: {
        mode: 'automatic',
        intervalSeconds: 604_800,
        lastSuccessAt: 900,
        nextRefreshAt: 604_800_000,
        sourceState: 'healthy',
      },
    };
    const write = async (polling: Record<string, unknown>) => {
      const adapter = createAdapter({
        queryOneRows: [
          {
            updated_at: 999,
            snapshot_hash: created.snapshotHash,
            protocol_payload_json: JSON.stringify(stored),
          },
        ],
      });
      await new IdentityMappingControlPlaneRepository(
        adapter,
        () => 1000
      ).updateFederationTrustSource('tenant_a', 'trust-source-1', {
        ...baseInput,
        expectedUpdatedAt: 999,
        protocolPayload: { ...basePayload, polling },
      });
      const update = adapter.executes.find((item) =>
        item.sql.includes('UPDATE federation_trust_sources')
      );
      return (JSON.parse(update?.params[4] as string) as { polling: Record<string, unknown> })
        .polling;
    };

    // Unchanged schedule: the next fetch time and history are kept.
    expect(await write({ mode: 'automatic', intervalSeconds: 604_800 })).toMatchObject({
      nextRefreshAt: 604_800_000,
      lastSuccessAt: 900,
    });
    // A shorter interval must not wait out the old one; the history is still kept.
    const shortened = await write({ mode: 'automatic', intervalSeconds: 900 });
    expect(shortened.nextRefreshAt).toBeUndefined();
    expect(shortened).toMatchObject({ intervalSeconds: 900, lastSuccessAt: 900 });
    // Manual to automatic is a schedule change too.
    expect(
      (await write({ mode: 'manual', intervalSeconds: 604_800 })).nextRefreshAt
    ).toBeUndefined();
  });

  it('still retires the runtime directory when the runtime policy itself changes', async () => {
    const seed = new IdentityMappingControlPlaneRepository(createAdapter({}), () => 1000);
    const created = await seed.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: basePayload,
    });
    const adapter = createAdapter({
      queryOneRows: [
        {
          updated_at: 999,
          snapshot_hash: created.snapshotHash,
          protocol_payload_json: JSON.stringify({
            ...basePayload,
            polling: { ...basePayload.polling, lastSuccessAt: 900 },
          }),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    const result = await repository.updateFederationTrustSource('tenant_a', 'trust-source-1', {
      ...baseInput,
      expectedUpdatedAt: 999,
      protocolPayload: {
        ...basePayload,
        runtimeResolution: { ...basePayload.runtimeResolution, priority: 5 },
        exceptions: { excludedEntityIds: ['https://new.example.test'] },
      },
    });
    expect(result.trustContextChanged).toBe(true);
    expect(
      adapter.executes.some((item) =>
        item.sql.includes('DELETE FROM federation_saml_runtime_entities')
      )
    ).toBe(true);
    const update = adapter.executes.find((item) =>
      item.sql.includes('UPDATE federation_trust_sources')
    );
    const written = JSON.parse(update?.params[4] as string) as {
      polling: Record<string, unknown>;
    };
    expect(written.polling.lastSuccessAt).toBeUndefined();
    expect(written.polling.sourceState).toBe('stale');
  });

  const sourceRow = {
    id: 'trust-source-1',
    source_type: 'saml_aggregate',
    source_key: 'research-federation',
    display_name: 'Research Federation',
    lifecycle_state: 'active',
    protocol_payload_json: JSON.stringify({
      ...basePayload,
      polling: {
        ...basePayload.polling,
        lastSuccessAt: 900,
        nextRefreshAt: 22_500,
        sourceState: 'healthy',
        acceptedValidUntil: '2099-01-01T00:00:00Z',
      },
      runtimeResolution: {
        ...basePayload.runtimeResolution,
        registrationAuthorities: ['https://ra.example.test'],
      },
      exceptions: { excludedEntityIds: ['https://excluded.example.test/sp'] },
    }),
    active_metadata_document_id: 'doc-1',
    created_at: 1000,
    updated_at: 1100,
  };

  it('reads one source with its status from the active document and last completed job', async () => {
    const adapter = createAdapter({
      queryOneRows: [sourceRow],
      queryRowSets: [
        [sourceRow],
        [{ trust_source_id: 'trust-source-1', total: 42 }],
        [
          {
            id: 'job-2',
            trust_source_id: 'trust-source-1',
            status: 'completed',
            refresh_mode: 'automatic',
            cursor_json: JSON.stringify({ entityCount: 42, verificationStatus: 'verified' }),
            created_at: 5000,
            updated_at: 5100,
          },
        ],
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    const read = await repository.getFederationTrustSource('tenant_a', 'trust-source-1');
    expect(read.federationTrustSource).toMatchObject({ id: 'trust-source-1' });
    expect(read.status).toEqual({
      sourceState: 'healthy',
      lastAttemptAt: null,
      lastSuccessAt: 900,
      nextRefreshAt: 22_500,
      consecutiveFailures: 0,
      lastErrorCode: null,
      acceptedValidUntil: '2099-01-01T00:00:00Z',
      activeMetadataDocumentId: 'doc-1',
      entityCount: 42,
      excludedCount: 1,
      idpSelection: { mode: 'authrim_search' },
      lastVerification: { status: 'verified', at: 5100 },
    });

    const missing = new IdentityMappingControlPlaneRepository(
      createAdapter({ queryOneRows: [null] }),
      () => 1000
    );
    await expect(
      missing.getFederationTrustSource('tenant_b', 'trust-source-1')
    ).rejects.toMatchObject({ status: 404 });
  });

  it('pages and searches the entities of the active document with exclusion and explicit flags', async () => {
    const summaries = [
      {
        entity_id: 'https://a.example.test/sp',
        entity_role: 'saml_sp',
        display_name: 'Alpha SP',
        summary_json: JSON.stringify({
          registrationAuthority: 'https://ra.example.test',
          logoUrl: 'https://a.example.test/logo.png',
          validUntil: '2099-01-01T00:00:00Z',
        }),
      },
      {
        entity_id: 'https://excluded.example.test/sp',
        entity_role: 'saml_sp',
        display_name: 'Excluded SP',
        summary_json: JSON.stringify({ registrationAuthority: 'https://ra.example.test' }),
      },
      {
        entity_id: 'https://other.example.test/sp',
        entity_role: 'ambiguous',
        display_name: null,
        summary_json: JSON.stringify({ registrationAuthority: 'https://elsewhere.example.test' }),
      },
    ];
    const admin = createAdapter({
      queryOneRows: [sourceRow, { total: 3 }],
      queryRowSets: [summaries],
    });
    const core = createAdapter({
      queryRows: [
        {
          id: 'provider-1',
          provider_type: 'saml_sp',
          config_json: JSON.stringify({ entityId: 'https://a.example.test/sp' }),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(admin, () => 1000, core);

    const page = await repository.listFederationTrustSourceEntities('tenant_a', 'trust-source-1', {
      q: 'a%b_',
      role: 'saml_sp',
      limit: 2,
    });
    expect(page.total).toBe(3);
    expect(page.explicitLookupAvailable).toBe(true);
    expect(page.items).toEqual([
      {
        entityId: 'https://a.example.test/sp',
        role: 'saml_sp',
        displayName: 'Alpha SP',
        logoUrl: 'https://a.example.test/logo.png',
        registrationAuthority: 'https://ra.example.test',
        entityCategories: [],
        validUntil: '2099-01-01T00:00:00Z',
        excluded: false,
        policyAllowed: true,
        explicitProviderId: 'provider-1',
        explicitProviderType: 'saml_sp',
      },
      {
        entityId: 'https://excluded.example.test/sp',
        role: 'saml_sp',
        displayName: 'Excluded SP',
        logoUrl: null,
        registrationAuthority: 'https://ra.example.test',
        entityCategories: [],
        validUntil: null,
        excluded: true,
        policyAllowed: true,
        explicitProviderId: null,
        explicitProviderType: null,
      },
    ]);
    // A third row means another page; the cursor carries the last row's sort key and entityID.
    expect(page.nextCursor).not.toBeNull();
    const pageQuery = admin.queries.find((item) => item.sql.includes('ORDER BY COALESCE'));
    expect(pageQuery?.sql).toContain("ESCAPE '\\'");
    expect(pageQuery?.params[2]).toBe('%a\\%b\\_%');
    expect(pageQuery?.params[4]).toBe('saml_sp');
    expect(pageQuery?.params.at(-1)).toBe(3);

    await expect(
      repository.listFederationTrustSourceEntities('tenant_a', 'trust-source-1', { role: 'idp' })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      repository.listFederationTrustSourceEntities('tenant_a', 'trust-source-1', {
        cursor: 'not-base64!',
      })
    ).rejects.toMatchObject({ status: 400 });

    const stateFilter = createAdapter({
      queryOneRows: [sourceRow],
      queryRowSets: [summaries],
    });
    const excludedPage = await new IdentityMappingControlPlaneRepository(
      stateFilter,
      () => 1000,
      createAdapter({ queryRows: [] })
    ).listFederationTrustSourceEntities('tenant_a', 'trust-source-1', { state: 'excluded' });
    expect(excludedPage.total).toBe(1);
    expect(excludedPage.items.map((item) => item.entityId)).toEqual([
      'https://excluded.example.test/sp',
    ]);

    await expect(
      new IdentityMappingControlPlaneRepository(
        createAdapter({ queryOneRows: [null] }),
        () => 1000
      ).listFederationTrustSourceEntities('tenant_b', 'trust-source-1', {})
    ).rejects.toMatchObject({ status: 404 });
  });

  it('orders the entities by name or entityID, either way, and pages in that order', async () => {
    const run = async (query: Record<string, string>, cursor?: string) => {
      const admin = createAdapter({
        queryOneRows: [sourceRow, { total: 3 }],
        queryRowSets: [
          [
            {
              entity_id: 'https://b.example.test/sp',
              entity_role: 'saml_sp',
              display_name: 'B',
              summary_json: '{}',
            },
            {
              entity_id: 'https://a.example.test/sp',
              entity_role: 'saml_sp',
              display_name: null,
              summary_json: '{}',
            },
          ],
        ],
      });
      const page = await new IdentityMappingControlPlaneRepository(
        admin,
        () => 1000,
        createAdapter({ queryRows: [] })
      ).listFederationTrustSourceEntities('tenant_a', 'trust-source-1', {
        ...query,
        cursor,
        limit: 1,
      });
      return { admin, page };
    };
    const byName = await run({});
    expect(byName.admin.queries.find((item) => item.sql.includes('ORDER BY'))?.sql).toContain(
      'ORDER BY COALESCE(e.display_name, e.entity_id) ASC, e.entity_id ASC'
    );
    const byIdDesc = await run({ sort: 'entityId', direction: 'desc' });
    const idQuery = byIdDesc.admin.queries.find((item) => item.sql.includes('ORDER BY'));
    expect(idQuery?.sql).toContain('ORDER BY e.entity_id DESC, e.entity_id DESC');
    // The cursor of an entityID order is the last entityID, and the next page goes the other way round.
    const next = byIdDesc.page.nextCursor!;
    const follow = await run({ sort: 'entityId', direction: 'desc' }, next);
    const followQuery = follow.admin.queries.find((item) => item.sql.includes('ORDER BY'));
    expect(followQuery?.sql).toContain(
      '(e.entity_id < ? OR (e.entity_id = ? AND e.entity_id < ?))'
    );
    expect(followQuery?.params.slice(-4, -1)).toEqual([
      'https://b.example.test/sp',
      'https://b.example.test/sp',
      'https://b.example.test/sp',
    ]);
    await expect(run({ sort: 'size' })).rejects.toMatchObject({ status: 400 });
    await expect(run({ direction: 'up' })).rejects.toMatchObject({ status: 400 });
  });

  it('narrows the entities by keyword and refuses too many or too long ones', async () => {
    const admin = createAdapter({
      queryOneRows: [sourceRow],
      queryRowSets: [
        [
          {
            entity_id: 'https://kanto.example.test/sp',
            entity_role: 'saml_sp',
            display_name: 'Kanto SP',
            summary_json: JSON.stringify({ keywords: ['category:location:kanto'] }),
          },
          {
            entity_id: 'https://kinki.example.test/sp',
            entity_role: 'saml_sp',
            display_name: 'Kinki SP',
            summary_json: JSON.stringify({ keywords: ['category:location:kinki'] }),
          },
          {
            entity_id: 'https://chubu.example.test/sp',
            entity_role: 'saml_sp',
            display_name: 'Chubu SP',
            summary_json: JSON.stringify({ keywords: ['category:location:chubu'] }),
          },
        ],
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(
      admin,
      () => 1000,
      createAdapter({ queryRows: [] })
    );
    const narrowed = await repository.listFederationTrustSourceEntities(
      'tenant_a',
      'trust-source-1',
      {
        keywords: [
          'category:location:kanto',
          ' category:location:kanto ',
          'category:location:kinki',
        ],
      }
    );
    expect(narrowed.total).toBe(2);
    expect(narrowed.items.map((item) => item.entityId)).toEqual([
      'https://kanto.example.test/sp',
      'https://kinki.example.test/sp',
    ]);
    await expect(
      repository.listFederationTrustSourceEntities('tenant_a', 'trust-source-1', {
        keywords: Array.from({ length: 21 }, (_, index) => `category:x:${index}`),
      })
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      repository.listFederationTrustSourceEntities('tenant_a', 'trust-source-1', {
        keywords: ['x'.repeat(257)],
      })
    ).rejects.toMatchObject({ status: 400 });
  });

  it('lists the keywords of the active document grouped by kind, narrowed by role', async () => {
    const admin = createAdapter({
      queryOneRows: [{ active_metadata_document_id: 'doc-1' }],
      queryRowSets: [
        [
          { summary_json: JSON.stringify({ keywords: ['category:location:kanto'] }) },
          {
            summary_json: JSON.stringify({
              keywords: ['category:location:kanto', 'category:location:kinki'],
            }),
          },
        ],
      ],
    });
    const result = await new IdentityMappingControlPlaneRepository(
      admin,
      () => 1000
    ).listFederationTrustSourceEntityKeywords('tenant_a', 'trust-source-1', { role: 'saml_idp' });
    expect(result.categories).toEqual([
      {
        type: 'location',
        values: [
          { value: 'category:location:kanto', label: 'kanto', count: 2 },
          { value: 'category:location:kinki', label: 'kinki', count: 1 },
        ],
      },
    ]);
    const query = admin.queries.find((item) =>
      item.sql.includes('FROM federation_saml_runtime_entities')
    );
    expect(query?.sql).toContain("e.entity_role IN (?, 'ambiguous')");
    expect(query?.params.slice(0, 3)).toEqual(['tenant_a', 'doc-1', 'saml_idp']);

    await expect(
      new IdentityMappingControlPlaneRepository(
        createAdapter({ queryOneRows: [null] }),
        () => 1000
      ).listFederationTrustSourceEntityKeywords('tenant_b', 'trust-source-1', {})
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      new IdentityMappingControlPlaneRepository(
        createAdapter({ queryOneRows: [{ active_metadata_document_id: null }] }),
        () => 1000
      ).listFederationTrustSourceEntityKeywords('tenant_a', 'trust-source-1', {})
    ).resolves.toEqual({ categories: [] });
  });

  it('counts what the service providers of the active document ask for, and how many require it', async () => {
    const admin = createAdapter({
      queryOneRows: [{ active_metadata_document_id: 'doc-1' }],
      queryRowSets: [
        [
          {
            summary_json: JSON.stringify({
              requestedAttributes: [
                {
                  name: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.6',
                  friendlyName: 'eduPersonPrincipalName',
                  required: true,
                },
                {
                  name: 'urn:oid:0.9.2342.19200300.100.1.3',
                  required: false,
                },
              ],
            }),
          },
          {
            summary_json: JSON.stringify({
              requestedAttributes: [
                {
                  name: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.6',
                  friendlyName: 'eduPersonPrincipalName',
                  required: false,
                },
              ],
            }),
          },
          {
            summary_json: '{}',
          },
        ],
      ],
    });
    const result = await new IdentityMappingControlPlaneRepository(
      admin,
      () => 1000
    ).listFederationTrustSourceRequestedAttributes('tenant_a', 'trust-source-1');
    expect(result).toEqual({
      attributes: [
        {
          name: 'urn:oid:1.3.6.1.4.1.5923.1.1.1.6',
          friendlyName: 'eduPersonPrincipalName',
          requestedBy: 2,
          requiredBy: 1,
        },
        {
          name: 'urn:oid:0.9.2342.19200300.100.1.3',
          friendlyName: null,
          requestedBy: 1,
          requiredBy: 0,
        },
      ],
      spTotal: 3,
      // A snapshot taken before the lists were kept would read fewer than it has.
      spRead: 2,
    });
    const query = admin.queries.find((item) =>
      item.sql.includes('FROM federation_saml_runtime_entities')
    );
    expect(query?.sql).toContain("entity_role IN ('saml_sp', 'ambiguous')");
    expect(query?.params.slice(0, 2)).toEqual(['tenant_a', 'doc-1']);

    await expect(
      new IdentityMappingControlPlaneRepository(
        createAdapter({ queryOneRows: [null] }),
        () => 1000
      ).listFederationTrustSourceRequestedAttributes('tenant_b', 'trust-source-1')
    ).rejects.toMatchObject({ status: 404 });
    await expect(
      new IdentityMappingControlPlaneRepository(
        createAdapter({ queryOneRows: [{ active_metadata_document_id: null }] }),
        () => 1000
      ).listFederationTrustSourceRequestedAttributes('tenant_a', 'trust-source-1')
    ).resolves.toEqual({ attributes: [], spTotal: 0, spRead: 0 });
  });

  it('groups keyword tokens by kind and leaves out what is not a category', () => {
    expect(
      groupFederationEntityKeywords([
        { keyword: 'category:organization_type:university', count: 3 },
        { keyword: 'category:location:kanto', count: 5 },
        { keyword: 'category:location:kinki', count: 5 },
        { keyword: 'category:location:', count: 1 },
        { keyword: 'plainword', count: 9 },
        { keyword: 'sector:health', count: 2 },
      ])
    ).toEqual([
      {
        type: 'location',
        values: [
          { value: 'category:location:kanto', label: 'kanto', count: 5 },
          { value: 'category:location:kinki', label: 'kinki', count: 5 },
        ],
      },
      {
        type: 'organization_type',
        values: [{ value: 'category:organization_type:university', label: 'university', count: 3 }],
      },
      { type: 'sector', values: [{ value: 'sector:health', label: 'health', count: 2 }] },
    ]);
  });

  it('keeps IdP and SP connections apart when they share an entityID', async () => {
    const shared = 'https://both.example.test/entity';
    const summaries = [
      { entity_id: shared, entity_role: 'saml_sp', display_name: 'Both (SP)', summary_json: '{}' },
      {
        entity_id: shared,
        entity_role: 'saml_idp',
        display_name: 'Both (IdP)',
        summary_json: '{}',
      },
      {
        entity_id: 'https://idp-only.example.test',
        entity_role: 'saml_sp',
        display_name: 'X',
        summary_json: '{}',
      },
    ];
    const core = createAdapter({
      queryRows: [
        {
          id: 'idp-1',
          provider_type: 'saml_idp',
          config_json: JSON.stringify({ entityId: shared }),
        },
        {
          id: 'idp-2',
          provider_type: 'saml_idp',
          config_json: JSON.stringify({ entityId: 'https://idp-only.example.test' }),
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(
      createAdapter({ queryOneRows: [sourceRow, { total: 3 }], queryRowSets: [summaries] }),
      () => 1000,
      core
    );
    const page = await repository.listFederationTrustSourceEntities(
      'tenant_a',
      'trust-source-1',
      {}
    );
    const bySignature = page.items.map((item) => [item.displayName, item.explicitProviderId]);
    // The SP row has no SP connection (only an IdP one exists), the IdP row has its own.
    expect(bySignature).toEqual([
      ['Both (SP)', null],
      ['Both (IdP)', 'idp-1'],
      ['X', null],
    ]);

    // state=explicit is evaluated per role against each role's explicit connection inventory.
    const stateAdapter = createAdapter({
      queryOneRows: [sourceRow],
      queryRowSets: [summaries],
    });
    const explicitPage = await new IdentityMappingControlPlaneRepository(
      stateAdapter,
      () => 1000,
      core
    ).listFederationTrustSourceEntities('tenant_a', 'trust-source-1', { state: 'explicit' });
    expect(explicitPage.items.map((item) => [item.displayName, item.explicitProviderId])).toEqual([
      ['Both (IdP)', 'idp-1'],
    ]);
  });

  it('applies the role filter to explicit connections of an entity with both roles', async () => {
    const shared = 'https://both.example.test/entity';
    const ambiguous = [
      { entity_id: shared, entity_role: 'ambiguous', display_name: 'Both', summary_json: '{}' },
    ];
    const connections = [
      { id: 'idp-1', provider_type: 'saml_idp', config_json: JSON.stringify({ entityId: shared }) },
      { id: 'sp-1', provider_type: 'saml_sp', config_json: JSON.stringify({ entityId: shared }) },
    ];
    const read = async (role: string | undefined, providers = connections) => {
      const admin = createAdapter({
        queryOneRows: [sourceRow],
        queryRowSets: [ambiguous],
      });
      const page = await new IdentityMappingControlPlaneRepository(
        admin,
        () => 1000,
        createAdapter({ queryRows: providers })
      ).listFederationTrustSourceEntities('tenant_a', 'trust-source-1', {
        role,
        state: 'explicit',
      });
      return {
        id: page.items[0]?.explicitProviderId ?? null,
        type: page.items[0]?.explicitProviderType ?? null,
        total: page.total,
      };
    };
    // No filter: the IdP first. With a role filter: that role's connection, and only its ids.
    expect(await read(undefined)).toEqual({ id: 'idp-1', type: 'saml_idp', total: 1 });
    expect(await read('saml_sp')).toEqual({ id: 'sp-1', type: 'saml_sp', total: 1 });
    expect(await read('saml_idp')).toEqual({ id: 'idp-1', type: 'saml_idp', total: 1 });
    // An IdP-only tenant: asking for the SP side finds no explicit connection.
    expect(await read('saml_sp', [connections[0]])).toEqual({ id: null, type: null, total: 0 });
  });

  it('keeps the last verification result across a 304 and reports it as unchanged', async () => {
    // The status query picks the latest completed job that recorded a verification.
    const adapter = createAdapter({
      queryOneRows: [sourceRow],
      queryRowSets: [
        [sourceRow],
        [],
        [
          {
            id: 'job-304',
            trust_source_id: 'trust-source-1',
            status: 'completed',
            refresh_mode: 'automatic',
            cursor_json: JSON.stringify({ notModified: true }),
            created_at: 6000,
            updated_at: 6001,
          },
          {
            id: 'job-verified',
            trust_source_id: 'trust-source-1',
            status: 'completed',
            refresh_mode: 'automatic',
            cursor_json: JSON.stringify({ verificationStatus: 'verified' }),
            created_at: 5000,
            updated_at: 5100,
          },
        ],
      ],
    });
    const read = await new IdentityMappingControlPlaneRepository(
      adapter,
      () => 1000
    ).getFederationTrustSource('tenant_a', 'trust-source-1');
    expect(read.status.lastVerification).toEqual({ status: 'verified', at: 5100 });

    // A not-modified job shows as completed with changed=false.
    const history = new IdentityMappingControlPlaneRepository(
      createAdapter({
        queryOneRows: [{ id: 'trust-source-1' }],
        queryRows: [
          {
            id: 'job-2',
            status: 'completed',
            refresh_mode: 'automatic',
            cursor_json: JSON.stringify({ notModified: true }),
            created_at: 6000,
            updated_at: 6001,
          },
        ],
      }),
      () => 1000
    );
    const [item] = await history.listFederationRefreshHistory('tenant_a', 'trust-source-1');
    expect(item).toMatchObject({ status: 'completed', changed: false, entityCount: null });
  });

  it('lists refresh history newest first with the entity-count change per completed job', async () => {
    const adapter = createAdapter({
      queryOneRows: [{ id: 'trust-source-1' }],
      queryRows: [
        {
          id: 'job-3',
          status: 'failed',
          refresh_mode: 'manual',
          cursor_json: JSON.stringify({ errorCode: 'metadata_fetch_failed' }),
          created_at: 7000,
          updated_at: 7001,
        },
        {
          id: 'job-2',
          status: 'completed',
          refresh_mode: 'automatic',
          cursor_json: JSON.stringify({
            documentId: 'doc-2',
            changed: true,
            entityCount: 45,
            verificationStatus: 'verified',
          }),
          created_at: 6000,
          updated_at: 6050,
        },
        {
          id: 'job-1',
          status: 'completed',
          refresh_mode: 'automatic',
          cursor_json: JSON.stringify({ documentId: 'doc-1', changed: true, entityCount: 42 }),
          created_at: 5000,
          updated_at: 5050,
        },
      ],
    });
    const repository = new IdentityMappingControlPlaneRepository(adapter, () => 1000);
    await expect(
      repository.listFederationRefreshHistory('tenant_a', 'trust-source-1', 10)
    ).resolves.toEqual([
      {
        jobId: 'job-3',
        trigger: 'manual',
        status: 'failed',
        startedAt: 7000,
        finishedAt: 7001,
        changed: null,
        entityCount: null,
        entityCountDelta: null,
        verificationStatus: null,
        errorCode: 'metadata_fetch_failed',
        documentId: null,
      },
      {
        jobId: 'job-2',
        trigger: 'automatic',
        status: 'completed',
        startedAt: 6000,
        finishedAt: 6050,
        changed: true,
        entityCount: 45,
        entityCountDelta: 3,
        verificationStatus: 'verified',
        errorCode: null,
        documentId: 'doc-2',
      },
      {
        jobId: 'job-1',
        trigger: 'automatic',
        status: 'completed',
        startedAt: 5000,
        finishedAt: 5050,
        changed: true,
        entityCount: 42,
        entityCountDelta: null,
        verificationStatus: null,
        errorCode: null,
        documentId: 'doc-1',
      },
    ]);
    expect(adapter.queries.at(-1)?.params).toEqual(['tenant_a', 'trust-source-1', 10]);
  });

  it('serves the reads through the Admin API and bumps the login cache and audits on update', async () => {
    const adapter = createAdapter({
      queryOneRows: [sourceRow, sourceRow, { total: 0 }, { id: 'trust-source-1' }],
      queryRowSets: [[sourceRow], [], [], [], []],
    });
    const app = createIdentityMappingApiApp(adapter);
    app.get(
      '/api/admin/federation/trust-sources/:trustSourceId',
      adminIdentityMappingFederationTrustSourceGetHandler
    );
    app.get(
      '/api/admin/federation/trust-sources/:trustSourceId/entities',
      adminIdentityMappingFederationTrustSourceEntitiesHandler
    );
    app.get(
      '/api/admin/federation/trust-sources/:trustSourceId/refresh-history',
      adminIdentityMappingFederationTrustSourceRefreshHistoryHandler
    );
    const env = { DB_ADMIN: adapter } as unknown as Env;
    const headers = { 'X-Tenant-Id': 'tenant_a' };

    const single = await app.request(
      '/api/admin/federation/trust-sources/trust-source-1',
      { headers },
      env
    );
    expect(single.status).toBe(200);
    await expect(single.json()).resolves.toMatchObject({
      federationTrustSource: { id: 'trust-source-1' },
      status: { excludedCount: 1 },
    });

    const entities = await app.request(
      '/api/admin/federation/trust-sources/trust-source-1/entities?q=alpha&limit=5',
      { headers },
      env
    );
    expect(entities.status).toBe(200);
    await expect(entities.json()).resolves.toEqual({
      items: [],
      nextCursor: null,
      total: 0,
      explicitLookupAvailable: true,
    });

    const history = await app.request(
      '/api/admin/federation/trust-sources/trust-source-1/refresh-history?limit=3',
      { headers },
      env
    );
    expect(history.status).toBe(200);
    await expect(history.json()).resolves.toEqual({ refreshHistory: [] });

    // Update through the API: the cache bump and the exceptions audit entry follow the write.
    const seed = new IdentityMappingControlPlaneRepository(createAdapter({}), () => 1000);
    const created = await seed.createFederationTrustSource('tenant_a', {
      ...baseInput,
      protocolPayload: basePayload,
    });
    const writeAdapter = createAdapter({
      // The idempotency lookup first (no earlier request), then the stored source.
      queryOneRows: [
        null,
        {
          updated_at: 999,
          snapshot_hash: created.snapshotHash,
          protocol_payload_json: JSON.stringify(basePayload),
        },
      ],
    });
    const writeApp = createIdentityMappingApiApp(writeAdapter);
    writeApp.use('*', async (c, next) => {
      c.set('adminAuth' as never, { userId: 'admin-1', permissions: ['admin:*'] } as never);
      await next();
    });
    writeApp.put(
      '/api/admin/federation/trust-sources/:trustSourceId',
      adminIdentityMappingFederationTrustSourceUpdateHandler
    );
    const update = await writeApp.request(
      '/api/admin/federation/trust-sources/trust-source-1',
      {
        method: 'PUT',
        headers: {
          ...headers,
          'Content-Type': 'application/json',
          'Idempotency-Key': 'federation-update-1',
        },
        body: JSON.stringify({
          ...baseInput,
          expectedUpdatedAt: 999,
          protocolPayload: {
            ...basePayload,
            exceptions: { excludedEntityIds: ['https://new.example.test'] },
            idpSelection: {
              mode: 'external_ds',
              discoveryServiceUrl: 'https://ds.example.test/WAYF',
            },
          },
        }),
      },
      { DB_ADMIN: writeAdapter }
    );
    expect(update.status).toBe(200);
    const updated = (await update.json()) as { result: Record<string, unknown> };
    expect(Object.keys(updated.result).sort()).toEqual([
      'id',
      'lifecycleState',
      'snapshotHash',
      'sourceKey',
      'sourceType',
      'tenantId',
      'updatedAt',
    ]);
    expect(federationSideEffects.bump).toHaveBeenCalledWith(expect.anything(), 'tenant_a');
    expect(federationSideEffects.audit).toHaveBeenCalledWith(
      expect.anything(),
      'saml.federation.exceptions_updated',
      'federation_trust_source',
      'trust-source-1',
      { added_entity_ids: ['https://new.example.test'], removed_entity_ids: [] },
      'warning'
    );
    expect(federationSideEffects.audit).toHaveBeenCalledWith(
      expect.anything(),
      'saml.federation.idp_selection_updated',
      'federation_trust_source',
      'trust-source-1',
      {}
    );
  });
});
