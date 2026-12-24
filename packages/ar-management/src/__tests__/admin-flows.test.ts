import { describe, it, expect, beforeEach, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const db = {
    query: vi.fn(),
    queryOne: vi.fn(),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(),
  };
  return {
    db,
    generateId: vi.fn(),
    audit: vi.fn(),
  };
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: mocks.db })),
    createAuditLogFromContext: mocks.audit,
    generateId: mocks.generateId,
    getLogger: vi.fn(() => ({
      module: vi.fn(() => ({
        error: vi.fn(),
        warn: vi.fn(),
        info: vi.fn(),
      })),
    })),
    getTenantIdFromContext: vi.fn(() => 'tenant-1'),
    // The tenant's profiles (admin database): only `members` (authentication methods) and
    // `short` (session) exist.
    requireDedicatedAdminDatabaseAdapter: vi.fn(() => ({
      queryOne: vi.fn(async (_sql: string, params: unknown[]) =>
        params[2] === (params[0] === 'session_profile' ? 'short' : 'members')
          ? {
              id: params[2],
              name: 'Profile',
              document_json: '{}',
              revision: 1,
              created_by: null,
              created_at: 0,
              updated_at: 0,
            }
          : null
      ),
    })),
  };
});

import { buildLoginFlowEditor } from '@authrim/ar-lib-core';
import {
  adminRpServiceFlowGetHandler,
  adminFlowAssignmentDeleteHandler,
  adminFlowAssignmentUpsertHandler,
  adminFlowCreateHandler,
  adminFlowDeleteHandler,
  adminFlowExportHandler,
  adminFlowImportHandler,
  adminFlowPublishHandler,
  adminFlowProtectionHandler,
  adminFlowUpdateHandler,
  adminFlowValidateHandler,
  seedDefaultRegistrationFlow,
} from '../admin-flows';

// Admin operations are recorded through the forwarding shim (see the helper).
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));

interface TestFlowRow {
  id: string;
  tenant_id: string;
  client_id: string | null;
  profile_id: string | null;
  name: string;
  description: string | null;
  graph_definition: string | null;
  compiled_plan: string | null;
  version: string;
  is_active: number;
  is_builtin: number;
  created_by: string | null;
  created_at: number;
  updated_by: string | null;
  updated_at: number;
  slug: string | null;
  display_name: string | null;
  kind: string;
  status: string;
  draft_editor_json: string | null;
  draft_runtime_base_json: string | null;
  published_version_id: string | null;
  deleted_at: number | null;
  template_id: string | null;
}

const validEditor = {
  nodes: [
    { id: 'entry', type: 'entry' },
    { id: 'complete', type: 'complete' },
  ],
  edges: [{ id: 'edge-1', source: 'entry', source_handle: 'next', target: 'complete' }],
};

let flows: TestFlowRow[];
let versions: Array<Record<string, unknown>>;
let assignments: Array<Record<string, unknown>>;

function createContext(options: {
  body?: unknown;
  params?: Record<string, string>;
  query?: Record<string, string>;
}) {
  const json = vi.fn((body: unknown, status?: number) => {
    return new Response(JSON.stringify(body), {
      status: status ?? 200,
      headers: { 'content-type': 'application/json' },
    });
  });

  return {
    env: {},
    req: {
      json: vi.fn(async () => options.body ?? {}),
      param: vi.fn((name: string) => options.params?.[name]),
      query: vi.fn((name?: string) => (name ? options.query?.[name] : (options.query ?? {}))),
    },
    get: vi.fn((name: string) => (name === 'adminAuth' ? { userId: 'admin-1' } : undefined)),
    json,
  } as never;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(response: Response): Promise<Record<string, unknown>> {
  const parsed: unknown = await response.json();
  if (!isRecord(parsed)) {
    throw new Error('Expected JSON response object');
  }
  return parsed;
}

function parseRuntimeJson(value: string | null | undefined): {
  flow_id?: string;
  flow_kind?: string;
  ui: { steps: Array<{ source_node_id: string }> };
} {
  if (!value) {
    throw new Error('Expected runtime JSON');
  }
  const parsed: unknown = JSON.parse(value);
  if (!isRecord(parsed) || !isRecord(parsed.ui) || !Array.isArray(parsed.ui.steps)) {
    throw new Error('Expected runtime JSON with ui.steps');
  }
  return parsed as {
    flow_id?: string;
    flow_kind?: string;
    ui: { steps: Array<{ source_node_id: string }> };
  };
}

function installDbMock() {
  mocks.db.queryOne.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('MAX(version_number)')) {
      const flowId = params[1];
      const versionNumbers = versions
        .filter((version) => version.flow_id === flowId)
        .map((version) => Number(version.version_number));
      return { version_number: versionNumbers.length > 0 ? Math.max(...versionNumbers) : null };
    }

    if (
      sql.includes('FROM flows') &&
      sql.includes('id = ?') &&
      sql.includes('deleted_at IS NULL')
    ) {
      const flowId = params.at(-1);
      return flows.find((flow) => flow.id === flowId && flow.deleted_at === null) ?? null;
    }

    if (sql.includes('FROM flows') && sql.includes('slug = ?')) {
      const slug = params[1];
      const excludeFlowId = params.length > 2 ? params[2] : null;
      return (
        flows.find(
          (flow) => flow.slug === slug && flow.id !== excludeFlowId && flow.deleted_at === null
        ) ?? null
      );
    }

    if (sql.includes('FROM flow_assignments')) {
      if (sql.includes('flow_id = ?')) {
        return (
          assignments.find(
            (assignment) => assignment.tenant_id === params[0] && assignment.flow_id === params[1]
          ) ?? null
        );
      }
      if (sql.includes('target_id IS NULL')) {
        return (
          assignments.find(
            (assignment) =>
              assignment.tenant_id === params[0] &&
              assignment.target_type === params[1] &&
              assignment.target_id === null &&
              assignment.flow_kind === params[2]
          ) ?? null
        );
      }
      return (
        assignments.find(
          (assignment) =>
            assignment.tenant_id === params[0] &&
            assignment.target_type === params[1] &&
            assignment.target_id === params[2] &&
            assignment.flow_kind === params[3]
        ) ?? null
      );
    }

    return null;
  });

  mocks.db.query.mockImplementation(async (sql: string) => {
    if (sql.includes('FROM flow_versions')) {
      return versions;
    }
    if (sql.includes('FROM flow_assignments')) {
      return assignments;
    }
    return flows;
  });

  mocks.db.execute.mockImplementation(async (sql: string, params: unknown[] = []) => {
    if (sql.includes('INSERT INTO flows')) {
      flows.push({
        id: String(params[0]),
        tenant_id: String(params[1]),
        client_id: params[2] as string | null,
        profile_id: params[3] as string | null,
        name: String(params[4]),
        description: params[5] as string | null,
        graph_definition: params[6] as string,
        compiled_plan: params[7] as string,
        version: String(params[8]),
        is_active: Number(params[9]),
        is_builtin: Number(params[10]),
        created_by: params[11] as string | null,
        created_at: Number(params[12]),
        updated_by: params[13] as string | null,
        updated_at: Number(params[14]),
        slug: String(params[15]),
        display_name: String(params[16]),
        kind: String(params[17]),
        status: String(params[18]),
        draft_editor_json: params[19] as string,
        draft_runtime_base_json: params[20] as string,
        published_version_id: null,
        deleted_at: null,
        template_id: params[21] as string | null,
      });
    }

    if (sql.includes('INSERT INTO flow_versions')) {
      versions.push({
        id: params[0],
        tenant_id: params[1],
        flow_id: params[2],
        version_number: params[3],
        schema_version: params[4],
        runtime_snapshot_json: params[5],
        editor_snapshot_json: params[6],
        validation_result_json: params[7],
        published_by: params[8],
        published_at: params[9],
        created_at: params[10],
      });
    }

    if (sql.includes('UPDATE flows') && sql.includes('published_version_id')) {
      const flow = flows.find((candidate) => candidate.id === params[5]);
      if (flow) {
        flow.status = String(params[0]);
        flow.is_active = 1;
        flow.published_version_id = String(params[1]);
      }
    }

    if (sql.startsWith('UPDATE flows SET')) {
      const flow = flows.find((candidate) => candidate.id === params.at(-1));
      const setClause = sql.match(/UPDATE flows SET (.*) WHERE tenant_id = \? AND id = \?/s)?.[1];
      if (flow && setClause) {
        const assignments = setClause.split(',').map((assignment) => assignment.trim());
        let paramIndex = 0;
        assignments.forEach((assignment) => {
          if (assignment === 'is_active = 0') {
            flow.is_active = 0;
            return;
          }
          if (assignment === 'is_active = 1') {
            flow.is_active = 1;
            return;
          }
          if (!assignment.includes('?')) {
            return;
          }
          const column = assignment.split('=')[0]?.trim();
          const value = params[paramIndex++];
          switch (column) {
            case 'display_name':
              flow.display_name = String(value);
              break;
            case 'name':
              flow.name = String(value);
              break;
            case 'kind':
              flow.kind = String(value);
              break;
            case 'status':
              flow.status = String(value);
              break;
            case 'draft_editor_json':
              flow.draft_editor_json = String(value);
              break;
            case 'graph_definition':
              flow.graph_definition = String(value);
              break;
            case 'draft_runtime_base_json':
              flow.draft_runtime_base_json = String(value);
              break;
            case 'compiled_plan':
              flow.compiled_plan = String(value);
              break;
            case 'published_version_id':
              flow.published_version_id = String(value);
              break;
            case 'deleted_at':
              flow.deleted_at = Number(value);
              break;
            case 'is_active':
              flow.is_active = Number(value);
              break;
            case 'template_id':
              flow.template_id = value as string | null;
              break;
            default:
              break;
          }
        });
      }
    }

    if (sql.includes('INSERT INTO flow_assignments')) {
      assignments.push({
        id: params[0],
        tenant_id: params[1],
        target_type: params[2],
        target_id: params[3],
        flow_kind: params[4],
        flow_id: params[5],
        enabled: params[6],
        created_at: params[7],
        updated_at: params[8],
      });
    }

    if (sql.includes('DELETE FROM flow_assignments')) {
      const tenantId = params[0];
      const targetType = params[1];
      const targetId = sql.includes('target_id IS NULL') ? null : params[2];
      const flowKind = sql.includes('target_id IS NULL') ? params[2] : params[3];
      assignments = assignments.filter(
        (assignment) =>
          !(
            assignment.tenant_id === tenantId &&
            assignment.target_type === targetType &&
            assignment.target_id === targetId &&
            assignment.flow_kind === flowKind
          )
      );
    }

    return { success: true, rowsAffected: 1 };
  });

  mocks.db.transaction.mockImplementation(async (fn: (tx: typeof mocks.db) => Promise<unknown>) => {
    return fn(mocks.db);
  });
  mocks.db.batch.mockImplementation(
    async (
      statements: Array<{ sql: string; params?: unknown[]; expectedRowsAffected?: number }>
    ) => {
      const results: unknown[] = [];
      for (const statement of statements) {
        const result = (await mocks.db.execute(statement.sql, statement.params)) as
          | { rowsAffected: number }
          | undefined;
        if (
          statement.expectedRowsAffected !== undefined &&
          result?.rowsAffected !== statement.expectedRowsAffected
        ) {
          throw new Error('database_batch_rows_affected_mismatch');
        }
        results.push(result);
      }
      return results;
    }
  );
}

function seedFlow(overrides: Partial<TestFlowRow> = {}) {
  flows.push({
    id: 'flow-1',
    tenant_id: 'tenant-1',
    client_id: null,
    profile_id: 'human-basic',
    name: 'Login Flow',
    description: null,
    graph_definition: JSON.stringify(validEditor),
    compiled_plan: null,
    version: '1.0.0',
    is_active: 1,
    is_builtin: 0,
    created_by: 'admin-1',
    created_at: 1,
    updated_by: 'admin-1',
    updated_at: 1,
    slug: 'login-flow',
    display_name: 'Login Flow',
    kind: 'login',
    status: 'draft',
    draft_editor_json: JSON.stringify(validEditor),
    draft_runtime_base_json: null,
    published_version_id: null,
    deleted_at: null,
    template_id: null,
    ...overrides,
  });
}

describe('admin Flow management handlers', () => {
  beforeEach(() => {
    flows = [];
    versions = [];
    assignments = [];
    vi.clearAllMocks();
    mocks.generateId.mockReset();
    mocks.generateId.mockReturnValue('generated-id');
    installDbMock();
  });

  it('refuses edit, delete and publish for a platform-protected flow', async () => {
    seedFlow({ is_builtin: 1 });
    for (const handler of [
      adminFlowUpdateHandler,
      adminFlowDeleteHandler,
      adminFlowPublishHandler,
    ]) {
      const response = await handler(
        createContext({ params: { id: 'flow-1' }, body: { display_name: 'Changed' } })
      );
      expect(response.status).toBe(403);
    }
    expect(versions).toHaveLength(0);
    expect(flows[0].display_name).toBe('Login Flow');
    expect(mocks.db.execute).not.toHaveBeenCalled();
  });

  it('does not let a tenant administrator clear platform protection', async () => {
    seedFlow({ is_builtin: 1 });
    const response = await adminFlowProtectionHandler(
      createContext({ params: { id: 'flow-1' }, body: { read_only: false } })
    );
    expect(response.status).toBe(403);
    expect(mocks.db.execute).not.toHaveBeenCalled();
  });

  it('lets only a global platform administrator change the protection flag', async () => {
    seedFlow();
    const context = createContext({ params: { id: 'flow-1' }, body: { read_only: true } });
    (context as { get: ReturnType<typeof vi.fn> }).get.mockImplementation((key: string) =>
      key === 'adminAuth'
        ? {
            userId: 'platform-admin',
            roles: ['ar_super_admin'],
            globalRoles: ['ar_super_admin'],
            permissions: ['*'],
            globalPermissions: ['*'],
            tenantScope: ['*'],
          }
        : undefined
    );
    const response = await adminFlowProtectionHandler(context);
    expect(response.status).toBe(200);
    expect(mocks.db.execute).toHaveBeenCalledWith(
      expect.stringContaining('SET is_builtin = ?'),
      expect.arrayContaining([1, 'platform-admin', 'tenant-1', 'flow-1'])
    );
  });

  it('does not allow draft create to set published status directly', async () => {
    const response = await adminFlowCreateHandler(
      createContext({
        body: {
          display_name: 'Login Flow',
          status: 'published',
        },
      })
    );

    expect(response.status).toBe(400);
    expect(await readJson(response)).toMatchObject({
      error: 'invalid_request',
      error_description: 'Use the publish endpoint to publish a Flow',
    });
    expect(flows).toHaveLength(0);
  });

  it('stores template id separately from localized template descriptions', async () => {
    const response = await adminFlowCreateHandler(
      createContext({
        body: {
          slug: 'academic-saml-login',
          display_name: 'Academic SAML Login',
          description: null,
          template_id: 'academic-saml-login',
          kind: 'login',
          editor: validEditor,
        },
      })
    );
    const body = await readJson(response);

    expect(response.status).toBe(201);
    expect(flows[0]).toMatchObject({
      slug: 'academic-saml-login',
      description: null,
      template_id: 'academic-saml-login',
    });
    expect(body.flow).toMatchObject({
      description: null,
      template_id: 'academic-saml-login',
    });
  });

  it('publishes a valid draft as an immutable version snapshot', async () => {
    seedFlow();
    mocks.generateId.mockReturnValue('version-1');

    const response = await adminFlowPublishHandler(createContext({ params: { id: 'flow-1' } }));

    expect(response.status).toBe(200);
    expect(versions).toHaveLength(1);
    expect(flows[0].published_version_id).toBe('version-1');
    expect(JSON.parse(String(versions[0].runtime_snapshot_json))).toMatchObject({
      flow_id: 'flow-1',
      flow_kind: 'login',
    });
    expect(assignments).toHaveLength(0);
  });

  const oidcConsentEditor = (config: Record<string, unknown>) => ({
    nodes: [
      { id: 'entry', type: 'entry' },
      {
        id: 'oidc-consent',
        type: 'consent',
        config: {
          ...config,
          completion_block: {
            id: 'oidc-authorization-completion',
            protocol: 'oidc',
            purpose: 'authorization',
            role: 'consent',
          },
        },
      },
      {
        id: 'oidc-complete',
        type: 'complete',
        config: {
          completion_block: {
            id: 'oidc-authorization-completion',
            protocol: 'oidc',
            purpose: 'authorization',
            role: 'output',
          },
        },
      },
    ],
    edges: [
      {
        id: 'entry:next->oidc-consent',
        source: 'entry',
        source_handle: 'next',
        target: 'oidc-consent',
      },
      {
        id: 'oidc-consent:accepted->oidc-complete',
        source: 'oidc-consent',
        source_handle: 'accepted',
        target: 'oidc-complete',
      },
    ],
  });

  const validateEditor = async (editor: unknown) =>
    readJson(await adminFlowValidateHandler(createContext({ body: { editor } })));

  it('refuses a consent node that still names a removed consent policy', async () => {
    const body = await validateEditor(
      oidcConsentEditor({
        consent_policy_ref: 'old-policy',
        statements: [{ statement_id: 'terms', required: true }],
      })
    );

    expect(body.valid).toBe(false);
    expect(body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'error',
          code: 'consent_policy_removed',
          node_id: 'oidc-consent',
        }),
      ])
    );
  });

  it.each([
    ['a non-list', 'terms'],
    ['an entry without an id', [{ required: true }]],
    ['a repeated statement', [{ statement_id: 'terms' }, { statement_id: 'terms' }]],
    ['a non-boolean required', [{ statement_id: 'terms', required: 'yes' }]],
  ])('refuses malformed statements: %s', async (_name, statements) => {
    const body = await validateEditor(oidcConsentEditor({ statements }));

    expect(body.valid).toBe(false);
    expect(body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'invalid_consent_statements', node_id: 'oidc-consent' }),
      ])
    );
  });

  it('keeps single-protocol missing or inactive consent statements publish-blocking', async () => {
    mocks.db.queryOne.mockResolvedValueOnce(null).mockResolvedValueOnce({
      is_active: 0,
      current_version_id: 'version-1',
    });
    const body = await validateEditor(
      oidcConsentEditor({
        statements: [
          { statement_id: 'missing', required: true },
          { statement_id: 'off', required: false },
        ],
      })
    );

    expect(body.valid).toBe(false);
    expect(body.errors).toMatchObject([
      { level: 'error', code: 'inactive_consent_statement', node_id: 'oidc-consent' },
      { level: 'error', code: 'inactive_consent_statement', node_id: 'oidc-consent' },
    ]);
  });

  it('refuses an active consent statement that has no published version', async () => {
    mocks.db.queryOne.mockResolvedValueOnce({ is_active: 1, current_version_id: null });
    const body = await validateEditor(
      oidcConsentEditor({ statements: [{ statement_id: 'draft-only', required: true }] })
    );

    expect(body.valid).toBe(false);
    expect(body.errors).toMatchObject([
      { code: 'missing_current_consent_statement_version', node_id: 'oidc-consent' },
    ]);
  });

  it('accepts an active consent statement with a published version', async () => {
    mocks.db.queryOne.mockResolvedValueOnce({ is_active: '1', current_version_id: 'version-1' });
    const body = await validateEditor(
      oidcConsentEditor({ statements: [{ statement_id: 'terms', required: true }] })
    );

    expect(body.errors).toEqual([]);
  });

  describe('a screen that asks for consent on its own submit', () => {
    const screenEditor = () => ({
      nodes: [
        { id: 'entry', type: 'entry' },
        {
          id: 'screen-1',
          type: 'screen',
          config: { screen_ref: 'signup', statements: [{ statement_id: 'terms', required: true }] },
        },
        { id: 'complete', type: 'complete' },
      ],
      edges: [
        { id: 'entry:next->screen-1', source: 'entry', source_handle: 'next', target: 'screen-1' },
        {
          id: 'screen-1:submitted->complete',
          source: 'screen-1',
          source_handle: 'submitted',
          target: 'complete',
        },
      ],
    });
    const asks = (fields: unknown[]) => {
      // The statement is checked first, then the screen it is asked on.
      mocks.db.queryOne
        .mockResolvedValueOnce({ is_active: 1, current_version_id: 'version-1' })
        .mockResolvedValueOnce({ id: 'signup', is_active: 1, fields_json: JSON.stringify(fields) });
    };

    it('accepts a screen that shows a consent box', async () => {
      asks([{ field: 'consent', label: 'Consent', block_type: 'consent_widget' }]);
      const body = await validateEditor(screenEditor());
      expect(body.errors).toEqual([]);
    });

    it('refuses a step that asks for consent but names no screen', async () => {
      mocks.db.queryOne.mockResolvedValueOnce({ is_active: 1, current_version_id: 'version-1' });
      const editor = screenEditor();
      delete (editor.nodes[1].config as { screen_ref?: string }).screen_ref;
      const body = await validateEditor(editor);
      expect(body.errors).toMatchObject([{ code: 'missing_consent_screen', node_id: 'screen-1' }]);
    });

    it('refuses a screen with no consent box, or one that is never shown', async () => {
      asks([{ field: 'title', label: 'Title', block_type: 'heading' }]);
      let body = await validateEditor(screenEditor());
      expect(body.errors).toMatchObject([{ code: 'missing_consent_widget', node_id: 'screen-1' }]);
      asks([
        {
          field: 'consent',
          label: 'Consent',
          block_type: 'consent_widget',
          display_condition: { mode: 'hidden' },
        },
      ]);
      body = await validateEditor(screenEditor());
      expect(body.errors).toMatchObject([{ code: 'missing_consent_widget', node_id: 'screen-1' }]);
    });
  });

  it('rejects a custom consent screen that has no consent widget', async () => {
    mocks.db.queryOne.mockResolvedValueOnce({
      id: 'screen-review-only',
      is_active: 1,
      fields_json: JSON.stringify([
        { field: 'heading.review', label: 'Review', block_type: 'heading' },
      ]),
    });
    const editor = {
      nodes: [
        { id: 'entry', type: 'entry' },
        {
          id: 'consent',
          type: 'consent',
          config: { screen_ref: 'screen-review-only' },
        },
        { id: 'complete', type: 'complete' },
      ],
      edges: [
        {
          id: 'entry:next->consent',
          source: 'entry',
          source_handle: 'next',
          target: 'consent',
        },
        {
          id: 'consent:accepted->complete',
          source: 'consent',
          source_handle: 'accepted',
          target: 'complete',
        },
      ],
    };

    const response = await adminFlowValidateHandler(createContext({ body: { editor } }));
    const body = await readJson(response);

    expect(body.valid).toBe(false);
    expect(body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          level: 'error',
          code: 'missing_consent_widget',
          node_id: 'consent',
        }),
      ])
    );
  });

  it('treats missing consent statements in multi-protocol completion branches as warnings', async () => {
    const editor = {
      nodes: [
        { id: 'entry', type: 'entry' },
        {
          id: 'saml-consent',
          type: 'consent',
          config: {
            statements: [{ statement_id: 'missing-saml', required: true }],
            completion_block: {
              id: 'saml-attribute-release-completion',
              protocol: 'saml',
              purpose: 'attribute_release',
              role: 'consent',
            },
          },
        },
        {
          id: 'saml-complete',
          type: 'complete',
          config: {
            completion_block: {
              id: 'saml-attribute-release-completion',
              protocol: 'saml',
              purpose: 'attribute_release',
              role: 'output',
            },
          },
        },
        {
          id: 'oidc-consent',
          type: 'consent',
          config: {
            statements: [{ statement_id: 'missing-oidc', required: true }],
            completion_block: {
              id: 'oidc-authorization-completion',
              protocol: 'oidc',
              purpose: 'authorization',
              role: 'consent',
            },
          },
        },
        {
          id: 'oidc-complete',
          type: 'complete',
          config: {
            completion_block: {
              id: 'oidc-authorization-completion',
              protocol: 'oidc',
              purpose: 'authorization',
              role: 'output',
            },
          },
        },
      ],
      edges: [
        {
          id: 'entry:next->saml-consent',
          source: 'entry',
          source_handle: 'next',
          target: 'saml-consent',
        },
        {
          id: 'entry:next->oidc-consent',
          source: 'entry',
          source_handle: 'next',
          target: 'oidc-consent',
        },
        {
          id: 'saml-consent:accepted->saml-complete',
          source: 'saml-consent',
          source_handle: 'accepted',
          target: 'saml-complete',
        },
        {
          id: 'oidc-consent:accepted->oidc-complete',
          source: 'oidc-consent',
          source_handle: 'accepted',
          target: 'oidc-complete',
        },
      ],
    };

    const response = await adminFlowValidateHandler(createContext({ body: { editor } }));
    const body = await readJson(response);

    expect(body.valid).toBe(true);
    expect(body.errors).toEqual([]);
    expect(body.warnings).toMatchObject([
      {
        level: 'warning',
        code: 'inactive_consent_statement',
        node_id: 'saml-consent',
      },
      {
        level: 'warning',
        code: 'inactive_consent_statement',
        node_id: 'oidc-consent',
      },
    ]);
  });

  it('accepts session check continue and authenticate output handles', async () => {
    const editor = {
      nodes: [
        { id: 'entry', type: 'entry' },
        { id: 'session-check', type: 'session_check' },
        {
          id: 'authentication',
          type: 'authentication',
          config: {
            authentication_profile_ref: 'default',
            outputs: [{ id: 'passkey', label: 'Passkey' }],
          },
        },
        { id: 'complete', type: 'complete' },
      ],
      edges: [
        {
          id: 'entry:next->session-check',
          source: 'entry',
          source_handle: 'next',
          target: 'session-check',
        },
        {
          id: 'session-check:continue->complete',
          source: 'session-check',
          source_handle: 'continue',
          target: 'complete',
        },
        {
          id: 'session-check:authenticate->authentication',
          source: 'session-check',
          source_handle: 'authenticate',
          target: 'authentication',
        },
        {
          id: 'authentication:passkey->complete',
          source: 'authentication',
          source_handle: 'passkey',
          target: 'complete',
        },
      ],
    };

    const response = await adminFlowValidateHandler(createContext({ body: { editor } }));
    const body = await readJson(response);

    expect(body.valid).toBe(true);
    expect(body.errors).toEqual([]);
    expect(Array.isArray(body.issues)).toBe(true);
    const issueCodes = (body.issues as Array<{ code: string }>).map((issue) => issue.code);
    expect(issueCodes).not.toContain('invalid_output_handle');
  });

  it('checks a registration step’s profile and policy before it can be published', async () => {
    const editorWith = (config: Record<string, unknown>) => ({
      nodes: [
        { id: 'entry', type: 'entry' },
        {
          id: 'registration',
          type: 'registration',
          config: { outputs: [{ id: 'passkey', label: 'Passkey' }], ...config },
        },
        { id: 'complete', type: 'complete' },
      ],
      edges: [
        { id: 'a', source: 'entry', source_handle: 'next', target: 'registration' },
        { id: 'b', source: 'registration', source_handle: 'passkey', target: 'complete' },
      ],
    });
    const codes = async (config: Record<string, unknown>) => {
      const response = await adminFlowValidateHandler(
        createContext({ body: { editor: editorWith(config) } })
      );
      const body = await readJson(response);
      return (body.errors as Array<{ code: string }>).map((issue) => issue.code);
    };

    expect(await codes({ authentication_profile_ref: 'members' })).toEqual([]);
    expect(await codes({ authentication_profile_ref: 'gone' })).toContain(
      'unsupported_authentication_profile'
    );
    expect(
      await codes({
        authentication_profile_ref: 'default',
        registration_policy: { eligibility: 'domain', allowed_domains: [] },
      })
    ).toContain('invalid_registration_policy');
    expect(
      await codes({
        authentication_profile_ref: 'default',
        registration_policy: { eligibility: 'domain', allowed_domains: ['example.com'] },
      })
    ).toEqual([]);
  });

  it('takes the sign-in Flow the console gives a tenant without one', async () => {
    const editor = buildLoginFlowEditor({
      profileRef: 'members',
      sessionProfileRef: 'short',
      completion: { behavior: 'service_site', service_site_path: '/portal' },
      unregistered: 'generic',
      onCancel: 'stay',
      consents: [],
    });
    const response = await adminFlowValidateHandler(createContext({ body: { editor } }));
    const body = await readJson(response);
    expect(body.errors).toEqual([]);
    expect(body.valid).toBe(true);
  });

  it('holds the runtime that is published to the profiles the tenant may name', async () => {
    const { validateRuntimeProfileRefs } = await import('../admin-flows');
    const exists = async (id: string) => id === 'short' || id === 'members';
    const runtime = (config: Record<string, unknown>) =>
      ({
        flow_kind: 'login',
        ui: { steps: [{ id: 's', component: 'authentication_method_selector', config }] },
      }) as never;
    expect(
      await validateRuntimeProfileRefs(
        runtime({ authentication_profile_ref: 'members', session_profile_ref: 'default' }),
        exists
      )
    ).toEqual([]);
    // A runtime naming what the editor never showed (another's, deleted, being deleted) is refused.
    const issues = await validateRuntimeProfileRefs(
      runtime({ authentication_profile_ref: 'gone', session_profile_ref: 'psp_deleting' }),
      exists
    );
    expect(issues.map((issue) => issue.code)).toEqual([
      'unsupported_authentication_profile',
      'unsupported_session_profile',
    ]);
    // Repeats take no room: a bad reference after many good ones is still found.
    const padded = {
      flow_kind: 'login',
      extra: Array.from({ length: 300 }, () => ({ authentication_profile_ref: 'members' })),
      ui: { steps: [{ id: 's', config: { session_profile_ref: 'gone' } }] },
    } as never;
    expect((await validateRuntimeProfileRefs(padded, exists)).map((i) => i.code)).toEqual([
      'unsupported_session_profile',
    ]);
    // One that names too many to check is refused, not passed.
    const many = {
      flow_kind: 'login',
      extra: Array.from({ length: 300 }, (_, i) => ({ authentication_profile_ref: `p${i}` })),
    } as never;
    expect((await validateRuntimeProfileRefs(many, async () => true)).map((i) => i.code)).toEqual([
      'runtime_profile_refs_unchecked',
    ]);
  });

  it('checks a sign-in step’s session profile and destination before it can be published', async () => {
    const editorWith = (config: Record<string, unknown>) => ({
      nodes: [
        { id: 'entry', type: 'entry' },
        { id: 'authentication', type: 'authentication', config },
        { id: 'complete', type: 'complete' },
      ],
      edges: [{ id: 'a', source: 'entry', source_handle: 'next', target: 'authentication' }],
    });
    const codes = async (config: Record<string, unknown>) => {
      const response = await adminFlowValidateHandler(
        createContext({ body: { editor: editorWith(config) } })
      );
      const body = await readJson(response);
      return (body.errors as Array<{ code: string }>).map((issue) => issue.code);
    };
    const base = { authentication_profile_ref: 'default' };

    expect(await codes({ ...base, session_profile_ref: 'short' })).not.toContain(
      'unsupported_session_profile'
    );
    expect(await codes({ ...base, session_profile_ref: 'gone' })).toContain(
      'unsupported_session_profile'
    );
    expect(await codes({ ...base, session_profile_ref: 'members' })).toContain(
      'unsupported_session_profile'
    );
    expect(
      await codes({ ...base, completion: { behavior: 'custom_url', redirect_url: '/welcome' } })
    ).not.toContain('invalid_login_completion');
    expect(await codes({ ...base, completion: { behavior: 'custom_url' } })).toContain(
      'invalid_login_completion'
    );
    expect(await codes({ ...base, completion: { behavior: 'elsewhere' } })).toContain(
      'invalid_login_completion'
    );
    // The sign-in options take their fixed values only.
    expect(
      await codes({ ...base, unregistered_signin: 'guide', on_cancel: 'error' })
    ).not.toContain('invalid_login_option');
    expect(await codes({ ...base, unregistered_signin: 'tell' })).toContain('invalid_login_option');
    expect(await codes({ ...base, on_cancel: true })).toContain('invalid_login_option');
  });

  it('gives a new tenant its sign-up: the default registration Flow, published and assigned', async () => {
    const seeded = await seedDefaultRegistrationFlow(mocks.db as never, 'tenant-1', 1000);
    expect(seeded).not.toBeNull();
    const flow = flows.find((row) => row.id === seeded?.flowId);
    expect(flow).toMatchObject({ kind: 'registration', status: 'published' });
    expect(flow?.published_version_id).toBeTruthy();
    const runtime = parseRuntimeJson(
      versions.find((version) => version.id === flow?.published_version_id)
        ?.runtime_snapshot_json as string
    );
    expect(runtime.ui.steps.map((step) => step.source_node_id)).toEqual([
      'request',
      'registration',
      'email-check',
      'account-create',
      'output',
    ]);
    expect(assignments).toContainEqual(
      expect.objectContaining({
        tenant_id: 'tenant-1',
        target_type: 'tenant',
        target_id: null,
        flow_kind: 'registration',
        flow_id: seeded?.flowId,
      })
    );
    // Once is enough: a tenant with a sign-up keeps it.
    expect(await seedDefaultRegistrationFlow(mocks.db as never, 'tenant-1', 1001)).toBeNull();
  });

  it('checks the statements of runtime steps as published, not only the editor nodes', async () => {
    seedFlow({
      draft_runtime_base_json: JSON.stringify({
        flow_kind: 'login',
        flow_id: 'flow-1',
        ui: {
          steps: [
            { id: 'entry:step', source_node_id: 'entry', component: 'interaction_context' },
            {
              id: 'consent:step',
              source_node_id: 'runtime-consent',
              component: 'consent_policy',
              render: true,
              config: { statements: [{ statement_id: 'missing-terms', required: true }] },
            },
          ],
        },
      }),
    });

    const response = await adminFlowPublishHandler(createContext({ params: { id: 'flow-1' } }));
    const body = await readJson(response);

    expect(response.status).toBe(400);
    const errors = (body.validation as { errors: Array<Record<string, unknown>> }).errors;
    const runtimeError = errors.find((issue) => issue.node_id === 'runtime-consent');
    expect(runtimeError?.code).toBe('inactive_consent_statement');
    expect(String(runtimeError?.path)).toContain('$.runtime.ui.steps[1]');
  });

  it('checks an imported screen step that asks for consent for a shown consent box', async () => {
    const publishWith = async (config: Record<string, unknown>) => {
      seedFlow({
        draft_runtime_base_json: JSON.stringify({
          flow_kind: 'login',
          flow_id: 'flow-1',
          ui: {
            steps: [
              { id: 'entry:step', source_node_id: 'entry', component: 'interaction_context' },
              { id: 'screen:step', source_node_id: 'screen-1', component: 'screen', config },
            ],
          },
        }),
      });
      const base = mocks.db.queryOne.getMockImplementation() as (
        sql: string,
        params: unknown[]
      ) => Promise<unknown>;
      mocks.db.queryOne.mockImplementation(async (sql: string, params: unknown[] = []) =>
        sql.includes('FROM flows')
          ? base(sql, params)
          : sql.includes('FROM screens')
            ? {
                id: 'signup',
                is_active: 1,
                fields_json: JSON.stringify([
                  { field: 'email', label: 'Email', block_type: 'field' },
                ]),
              }
            : { is_active: 1, current_version_id: 'version-1' }
      );
      const response = await adminFlowPublishHandler(createContext({ params: { id: 'flow-1' } }));
      const body = await readJson(response);
      return (body.validation as { errors: Array<Record<string, unknown>> } | undefined)?.errors;
    };

    const noBox = await publishWith({
      screen_ref: 'signup',
      statements: [{ statement_id: 'terms', required: true }],
    });
    expect(noBox?.find((issue) => issue.node_id === 'screen-1')?.code).toBe(
      'missing_consent_widget'
    );
  });

  // What a publish of a runtime with these steps answers, the database knowing one screen whose
  // fields are `fields` and statements that are all active.
  const publishSteps = async (
    steps: Array<Record<string, unknown>>,
    fields: Array<Record<string, unknown>>,
    // The one screen key the database knows; any other reference finds nothing (as in a tenant
    // whose screens carry real keys, not the generic `basic_profile`).
    knownKey?: string
  ) => {
    seedFlow({
      draft_runtime_base_json: JSON.stringify({
        flow_kind: 'login',
        flow_id: 'flow-1',
        ui: {
          steps: [
            {
              id: 'entry:step',
              source_node_id: 'entry',
              component: 'interaction_context',
              render: false,
            },
            ...steps,
          ],
        },
      }),
    });
    const base = mocks.db.queryOne.getMockImplementation() as (
      sql: string,
      params: unknown[]
    ) => Promise<unknown>;
    mocks.db.queryOne.mockImplementation(async (sql: string, params: unknown[] = []) =>
      sql.includes('FROM flows')
        ? base(sql, params)
        : sql.includes('FROM screens')
          ? knownKey && !params.includes(knownKey)
            ? null
            : {
                id: 'signup',
                screen_key: 'signup',
                is_active: 1,
                fields_json: JSON.stringify(fields),
              }
          : { is_active: 1, current_version_id: 'version-1' }
    );
    const response = await adminFlowPublishHandler(createContext({ params: { id: 'flow-1' } }));
    const body = await readJson(response);
    return {
      status: response.status,
      errors: (body.validation as { errors?: Array<Record<string, unknown>> } | undefined)?.errors,
      warnings: (body.validation as { warnings?: Array<Record<string, unknown>> } | undefined)
        ?.warnings,
    };
  };
  const consentBox = [{ field: 'consent', label: 'Consent', block_type: 'consent_widget' }];
  const terms = { statements: [{ statement_id: 'terms', required: true }] };

  it('warns of the same statement asked on a screen and in a consent step, and still publishes', async () => {
    const result = await publishSteps(
      [
        {
          id: 'screen:step',
          source_node_id: 'screen-1',
          component: 'screen',
          render: true,
          config: { screen_ref: 'signup', ...terms },
        },
        {
          id: 'consent:step',
          source_node_id: 'consent-1',
          component: 'consent_policy',
          render: true,
          config: terms,
        },
      ],
      consentBox
    );
    expect(result.status).toBe(200);
    expect(result.errors ?? []).toEqual([]);
    expect(
      (result.warnings ?? []).find((issue) => issue.code === 'duplicate_consent_statement')
    ).toMatchObject({ node_id: 'consent-1' });
  });

  it('judges the generic basic_profile screen by the screen the runtime would show', async () => {
    const result = await publishSteps(
      [
        {
          id: 'screen:step',
          source_node_id: 'screen-1',
          component: 'screen',
          render: true,
          config: { screen_ref: 'basic_profile', ...terms },
        },
      ],
      consentBox,
      'profile_completion'
    );
    expect(result.status).toBe(200);
    expect(result.errors ?? []).toEqual([]);
  });

  it('checks a sign-in method selector that asks for consent like any other screen step', async () => {
    const noBox = await publishSteps(
      [
        {
          id: 'login:step',
          source_node_id: 'login-1',
          component: 'authentication_method_selector',
          render: true,
          config: { screen_ref: 'signup', ...terms },
        },
      ],
      [{ field: 'email', label: 'Email', block_type: 'field' }]
    );
    expect(noBox.errors?.find((issue) => issue.node_id === 'login-1')?.code).toBe(
      'missing_consent_widget'
    );
  });

  it('warns of a statement a sign-in method selector and a consent step both ask', async () => {
    const duplicated = await publishSteps(
      [
        {
          id: 'login:step',
          source_node_id: 'login-1',
          component: 'authentication_method_selector',
          render: true,
          config: { screen_ref: 'signup', ...terms },
        },
        {
          id: 'consent:step',
          source_node_id: 'consent-1',
          component: 'consent_policy',
          render: true,
          config: terms,
        },
      ],
      consentBox
    );
    expect(
      (duplicated.warnings ?? []).some((issue) => issue.code === 'duplicate_consent_statement')
    ).toBe(true);
  });

  it('increments publish version numbers returned as strings by adapters', async () => {
    seedFlow();
    versions.push({ flow_id: 'flow-1', version_number: '2' });
    mocks.generateId.mockReturnValue('version-3');

    const response = await adminFlowPublishHandler(createContext({ params: { id: 'flow-1' } }));
    const body = await readJson(response);

    expect(response.status).toBe(200);
    expect(body.version).toMatchObject({ id: 'version-3', version_number: 3 });
  });

  it('rebuilds draft runtime when the editor changes without an explicit runtime body', async () => {
    seedFlow({
      draft_runtime_base_json: JSON.stringify({
        flow_kind: 'login',
        flow_id: 'flow-1',
        ui: {
          steps: [{ id: 'entry:step', source_node_id: 'entry', component: 'interaction_context' }],
        },
      }),
    });
    const nextEditor = {
      nodes: [
        { id: 'entry', type: 'entry' },
        { id: 'profile', type: 'screen' },
        { id: 'complete', type: 'complete' },
      ],
      edges: [
        { id: 'edge-1', source: 'entry', source_handle: 'next', target: 'profile' },
        { id: 'edge-2', source: 'profile', source_handle: 'submitted', target: 'complete' },
      ],
    };

    const response = await adminFlowUpdateHandler(
      createContext({ params: { id: 'flow-1' }, body: { editor: nextEditor } })
    );

    expect(response.status).toBe(200);
    const runtime = parseRuntimeJson(flows[0]?.draft_runtime_base_json);
    expect(runtime.ui.steps.map((step) => step.source_node_id)).toEqual([
      'entry',
      'profile',
      'complete',
    ]);
  });

  it('sanitizes imported runtime-only and secret-like fields before saving', async () => {
    mocks.generateId.mockReturnValue('flow-imported');

    const response = await adminFlowImportHandler(
      createContext({
        body: {
          schema_version: 'authrim.login_ui.contract.v1',
          mode: 'export',
          runtime: {
            flow_kind: 'login',
            flow_id: 'foreign-flow',
            ui: { steps: [] },
            csrfToken: 'secret-csrf',
            security: { token: 'secret-token' },
          },
          preview: {
            display_name: 'Imported Login',
            slug: 'imported-login',
            template_id: 'default-login',
          },
          editor: validEditor,
        },
      })
    );

    expect(response.status).toBe(201);
    expect(flows).toHaveLength(1);
    const saved = JSON.stringify({
      runtime: flows[0].draft_runtime_base_json,
      editor: flows[0].draft_editor_json,
    });
    expect(saved).not.toContain('secret-csrf');
    expect(saved).not.toContain('secret-token');
    expect(flows[0].template_id).toBe('default-login');
    expect(parseRuntimeJson(flows[0]?.draft_runtime_base_json)).toMatchObject({
      flow_id: 'flow-imported',
      flow_kind: 'login',
    });
  });

  it('exports template id in the Flow preview metadata', async () => {
    seedFlow({ template_id: 'academic-saml-login' });

    const response = await adminFlowExportHandler(createContext({ params: { id: 'flow-1' } }));
    const body = await readJson(response);

    expect(response.status).toBe(200);
    expect(body.preview).toMatchObject({
      flow_id: 'flow-1',
      slug: 'login-flow',
      display_name: 'Login Flow',
      template_id: 'academic-saml-login',
    });
  });

  it('only enables assignments to a published Flow of the same kind', async () => {
    seedFlow({ status: 'draft', published_version_id: null });

    const unpublishedResponse = await adminFlowAssignmentUpsertHandler(
      createContext({
        body: {
          target_type: 'oidc_client',
          target_id: 'client-1',
          flow_kind: 'login',
          flow_id: 'flow-1',
          enabled: true,
        },
      })
    );

    expect(unpublishedResponse.status).toBe(400);
    expect(assignments).toHaveLength(0);

    flows[0].status = 'published';
    flows[0].published_version_id = 'version-1';
    const mismatchResponse = await adminFlowAssignmentUpsertHandler(
      createContext({
        body: {
          target_type: 'oidc_client',
          target_id: 'client-1',
          flow_kind: 'registration',
          flow_id: 'flow-1',
          enabled: true,
        },
      })
    );

    expect(mismatchResponse.status).toBe(400);
    expect(assignments).toHaveLength(0);

    const validResponse = await adminFlowAssignmentUpsertHandler(
      createContext({
        body: {
          target_type: 'oidc_client',
          target_id: 'client-1',
          flow_kind: 'login',
          flow_id: 'flow-1',
          enabled: true,
        },
      })
    );

    expect(validResponse.status).toBe(200);
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toMatchObject({
      id: 'generated-id',
      target_type: 'oidc_client',
      target_id: 'client-1',
      flow_kind: 'login',
      flow_id: 'flow-1',
      enabled: 1,
    });
  });

  it('rejects non-boolean assignment enabled values', async () => {
    seedFlow({ status: 'published', published_version_id: 'version-1' });

    const response = await adminFlowAssignmentUpsertHandler(
      createContext({
        body: {
          target_type: 'oidc_client',
          target_id: 'client-1',
          flow_kind: 'login',
          flow_id: 'flow-1',
          enabled: 'false',
        },
      })
    );

    expect(response.status).toBe(400);
    expect(assignments).toHaveLength(0);
  });

  it('replaces duplicate assignments for the same target and Flow kind', async () => {
    seedFlow({ status: 'published', published_version_id: 'version-1' });
    seedFlow({
      id: 'flow-2',
      slug: 'login-flow-2',
      display_name: 'Login Flow 2',
      status: 'published',
      published_version_id: 'version-2',
    });
    assignments.push(
      {
        id: 'assignment-old',
        tenant_id: 'tenant-1',
        target_type: 'tenant',
        target_id: null,
        flow_kind: 'login',
        flow_id: 'flow-1',
        enabled: 1,
        created_at: 100,
        updated_at: 100,
      },
      {
        id: 'assignment-duplicate',
        tenant_id: 'tenant-1',
        target_type: 'tenant',
        target_id: null,
        flow_kind: 'login',
        flow_id: 'flow-1',
        enabled: 1,
        created_at: 101,
        updated_at: 101,
      }
    );

    const response = await adminFlowAssignmentUpsertHandler(
      createContext({
        body: {
          target_type: 'tenant',
          target_id: null,
          flow_kind: 'login',
          flow_id: 'flow-2',
          enabled: true,
        },
      })
    );

    expect(response.status).toBe(200);
    expect(assignments).toHaveLength(1);
    expect(assignments[0]).toMatchObject({
      id: 'generated-id',
      target_type: 'tenant',
      target_id: null,
      flow_kind: 'login',
      flow_id: 'flow-2',
      enabled: 1,
    });
  });

  it('deletes an existing Flow assignment for the selected target and kind', async () => {
    seedFlow({ status: 'published', published_version_id: 'version-1' });
    assignments.push({
      id: 'assignment-1',
      tenant_id: 'tenant-1',
      target_type: 'oidc_client',
      target_id: 'client-1',
      flow_kind: 'login',
      flow_id: 'flow-1',
      enabled: 1,
      created_at: 100,
      updated_at: 100,
    });

    const response = await adminFlowAssignmentDeleteHandler(
      createContext({
        body: {
          target_type: 'oidc_client',
          target_id: 'client-1',
          flow_kind: 'login',
        },
      })
    );

    expect(response.status).toBe(200);
    expect(assignments).toHaveLength(0);
  });

  it('deletes a published Flow when it has no assignments', async () => {
    seedFlow({ status: 'published', published_version_id: 'version-1' });

    const response = await adminFlowDeleteHandler(createContext({ params: { id: 'flow-1' } }));

    expect(response.status).toBe(200);
    expect(flows[0]).toMatchObject({
      status: 'disabled',
      is_active: 0,
      deleted_at: expect.any(Number),
    });
  });

  it('does not delete an assigned published Flow', async () => {
    seedFlow({ status: 'published', published_version_id: 'version-1' });
    assignments.push({
      id: 'assignment-1',
      tenant_id: 'tenant-1',
      target_type: 'tenant',
      target_id: null,
      flow_kind: 'login',
      flow_id: 'flow-1',
      enabled: 1,
      created_at: 100,
      updated_at: 100,
    });

    const response = await adminFlowDeleteHandler(createContext({ params: { id: 'flow-1' } }));

    expect(response.status).toBe(409);
    expect(await readJson(response)).toMatchObject({
      error: 'conflict',
      error_description: 'Flow is assigned and cannot be deleted',
    });
  });
});

describe('RP definition database booleans', () => {
  it.each([
    [true, true],
    [1, 1],
    [false, true],
    [0, 1],
    [true, false],
    [1, 0],
  ])(
    'reads assignment enabled=%s and flow active=%s without a dialect-dependent result',
    async (enabled, active) => {
      mocks.db.queryOne.mockResolvedValueOnce({ client_id: 'rp' }).mockResolvedValueOnce({
        id: 'owned',
        published_version_id: 'v1',
        editor_snapshot_json: JSON.stringify(validEditor),
        enabled,
        status: 'published',
        is_active: active,
      });
      const response = await adminRpServiceFlowGetHandler(createContext({ params: { id: 'rp' } }));
      expect(await response.json()).toMatchObject({
        service_flow: {
          active: (enabled === true || enabled === 1) && (active === true || active === 1),
        },
      });
    }
  );
});
