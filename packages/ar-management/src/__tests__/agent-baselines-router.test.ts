import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AdminAgentAuditWriter } from '@authrim/ar-agent-access/core';
import {
  ADMIN_PERMISSIONS,
  type AdminAuthContext,
  type DatabaseAdapter,
} from '@authrim/ar-lib-core';
import {
  agentBaselinesRouter,
  agentTemplatesRouter,
} from '../routes/admin-management/agent-baselines';

const adapter = {
  query: vi.fn(),
  queryOne: vi.fn(),
  execute: vi.fn(),
  batch: vi.fn<DatabaseAdapter['batch']>(),
  transaction: vi.fn(),
};

const audit = vi.hoisted(() => ({ prepare: vi.fn<AdminAgentAuditWriter>() }));
vi.mock('@authrim/ar-agent-access/platform/cloudflare/admin-agent-audit-writer', () => ({
  createCloudflareAdminAgentAuditWriter: () => audit.prepare,
}));

const reader = vi.hoisted(() => ({ readCurrent: vi.fn() }));
const settings = vi.hoisted(() => ({ get: vi.fn() }));

vi.mock('@authrim/ar-agent-access/platform/cloudflare/tenant-configuration-reader', () => ({
  CloudflareTenantConfigurationReader: class {
    readCurrent = reader.readCurrent;
  },
}));

vi.mock('@authrim/ar-agent-access/platform/cloudflare/tenant-settings', () => ({
  CloudflareAgentSettingsProvider: class {
    get = settings.get;
  },
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    adminAuthMiddleware:
      () =>
      async (c: { set: (name: string, value: unknown) => void }, next: () => Promise<void>) => {
        c.set('adminAuth', authContext);
        await next();
      },
    requireDedicatedAdminDatabaseAdapter: () => adapter,
  };
});

let authContext: AdminAuthContext;

function app() {
  const result = new Hono();
  result.route('/api/admin/agent-templates', agentTemplatesRouter as never);
  result.route('/api/admin/agent-baselines', agentBaselinesRouter as never);
  return result;
}

function request(path: string, method = 'GET', value?: unknown) {
  return app().request(
    path,
    {
      method,
      headers: value ? { 'content-type': 'application/json' } : undefined,
      body: value ? JSON.stringify(value) : undefined,
    },
    {
      DEFAULT_TENANT_ID: 'control',
      ENABLE_AGENT_MCP: 'true',
    } as never
  );
}

function configurationProfile() {
  return {
    schemaVersion: 'authrim-agent-plan-v1',
    goal: 'Apply an approved Authrim configuration change',
    steps: [
      {
        id: 'client-metadata',
        operation: 'admin.write.clients.metadata',
        toolContractVersion: '1',
        input: {
          client_id: 'client-1',
          client_name: 'Configured client',
        },
        resourcePrecondition: 'per-tenant-validation',
      },
    ],
  };
}

describe('Agent template and baseline control plane', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    audit.prepare.mockResolvedValue([
      { sql: 'SELECT ? AS iceberg_audit_test_receipt', params: ['test-audit'] },
    ]);
    authContext = {
      userId: 'platform-admin',
      authMethod: 'session',
      roles: [],
      tenantId: 'control',
      tenantScope: ['*'],
      permissions: [
        ADMIN_PERMISSIONS.AGENT_TEMPLATES_PUBLISH,
        ADMIN_PERMISSIONS.AGENT_BASELINES_READ,
        ADMIN_PERMISSIONS.AGENT_BASELINES_WRITE,
        ADMIN_PERMISSIONS.AGENT_BASELINES_APPLY,
        ADMIN_PERMISSIONS.BULK_PLANS_APPLY,
      ],
      hierarchyLevel: 100,
      mfaVerified: true,
      authenticationTimeMs: Date.now(),
    };
    // The scope is global through a global assignment, which gives these permissions.
    authContext = { ...authContext, globalPermissions: authContext.permissions };
    adapter.query.mockResolvedValue([]);
    adapter.queryOne.mockResolvedValue(null);
    adapter.batch.mockResolvedValue([
      { success: true, rowsAffected: 1 },
      { success: true, rowsAffected: 1 },
    ]);
    reader.readCurrent.mockResolvedValue({ client_name: 'Changed client' });
    settings.get.mockResolvedValue({ bulkCanaryProtected: false });
  });

  it('creates a managed report-only baseline with an atomic audit batch', async () => {
    const response = await request('/api/admin/agent-baselines', 'POST', {
      name: 'OIDC baseline',
      mode: 'managed',
      enforcement: 'report_only',
      definition: {
        schemaVersion: 'authrim-agent-baseline-v1',
        taskSet: { id: 'task-set', version: 1, digest: 'x'.repeat(32) },
        configurationProfile: configurationProfile(),
      },
    });
    expect(response.status).toBe(201);
    expect(adapter.batch).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({
          sql: 'SELECT ? AS iceberg_audit_test_receipt',
          params: ['test-audit'],
        }),
      ])
    );
    expect(
      adapter.batch.mock.calls
        .flatMap(([statements]) => statements)
        .some(({ sql }) => sql.includes('INSERT INTO agent_policy_definitions'))
    ).toBe(true);
    expect(audit.prepare).toHaveBeenCalledWith(
      adapter,
      expect.objectContaining({
        tenantId: 'control',
        action: 'agent.baseline.created',
        resourceType: 'agent_baseline',
        actorType: 'admin_user',
        actorSub: 'admin_user:platform-admin',
        severity: 'info',
      }),
      undefined
    );
  });

  it('rejects a one-time baseline that requests auto-remediation', async () => {
    const response = await request('/api/admin/agent-baselines', 'POST', {
      name: 'Unsafe baseline',
      mode: 'one_time',
      enforcement: 'standard_auto_remediation',
      definition: {
        schemaVersion: 'authrim-agent-baseline-v1',
        taskSet: { id: 'task-set', version: 1, digest: 'x'.repeat(32) },
        configurationProfile: configurationProfile(),
      },
    });
    expect(response.status).toBe(400);
    expect(adapter.batch).not.toHaveBeenCalled();
  });

  it('requires fresh MFA to opt in to managed standard auto-remediation', async () => {
    authContext = { ...authContext, mfaVerified: false };
    const response = await request('/api/admin/agent-baselines', 'POST', {
      name: 'Managed baseline',
      mode: 'managed',
      enforcement: 'standard_auto_remediation',
      definition: {
        schemaVersion: 'authrim-agent-baseline-v1',
        taskSet: { id: 'task-set', version: 1, digest: 'x'.repeat(32) },
        configurationProfile: configurationProfile(),
      },
    });
    expect(response.status).toBe(403);
    expect(adapter.batch).not.toHaveBeenCalled();
  });

  it('requires fresh MFA before approving a managed exception', async () => {
    authContext = { ...authContext, mfaVerified: false };
    const response = await request(
      '/api/admin/agent-baselines/assignments/assignment-1/exceptions',
      'POST',
      {
        fields: ['client.redirect_uris'],
        reason: 'Temporary exception',
        expires_at: Date.now() + 60_000,
      }
    );
    expect(response.status).toBe(403);
    expect(adapter.batch).not.toHaveBeenCalled();
  });

  it('rejects a managed exception outside the administrator tenant scope', async () => {
    authContext = { ...authContext, tenantScope: ['tenant-allowed'] };
    adapter.queryOne.mockResolvedValue({
      assignment_id: 'assignment-1',
      baseline_id: 'baseline-1',
      baseline_version: 1,
      tenant_id: 'tenant-other',
      source_bulk_plan_id: 'bulk-1',
      source_bulk_plan_version: 1,
      assigned_by: 'platform-admin',
      assigned_at: 1,
      last_evaluated_at: null,
      drift_status: 'drifted',
      drift_digest: 'drift-1',
      control_tenant_id: 'control',
      baseline_name: 'Client baseline',
      baseline_origin_kind: 'managed:report_only',
      baseline_metadata_json: JSON.stringify({ mode: 'managed', enforcement: 'report_only' }),
      definition_json: JSON.stringify({
        schemaVersion: 'authrim-agent-baseline-v1',
        taskSet: { id: 'task-set', version: 1, digest: 'x'.repeat(32) },
        configurationProfile: configurationProfile(),
      }),
      definition_digest: 'baseline-definition-digest',
      baseline_status: 'active',
      baseline_created_by: 'platform-admin',
      baseline_created_at: 1,
    });
    const response = await request(
      '/api/admin/agent-baselines/assignments/assignment-1/exceptions',
      'POST',
      {
        fields: ['client-metadata.client_name'],
        reason: 'Temporary exception',
        expires_at: Date.now() + 60_000,
      }
    );
    expect(response.status).toBe(403);
    expect(adapter.batch).not.toHaveBeenCalled();
  });

  it('rejects a managed exception in another tenant when the global scope does not bring the permission', async () => {
    // The apply permission is held for the control tenant only; the global assignment is a viewer.
    authContext = { ...authContext, tenantScope: ['*'], globalPermissions: [] };
    adapter.queryOne.mockResolvedValue({
      assignment_id: 'assignment-1',
      baseline_id: 'baseline-1',
      baseline_version: 1,
      tenant_id: 'tenant-other',
      source_bulk_plan_id: 'bulk-1',
      source_bulk_plan_version: 1,
      assigned_by: 'platform-admin',
      assigned_at: 1,
      last_evaluated_at: null,
      drift_status: 'drifted',
      drift_digest: 'drift-1',
      control_tenant_id: 'control',
      baseline_name: 'Client baseline',
      baseline_origin_kind: 'managed:report_only',
      baseline_metadata_json: JSON.stringify({ mode: 'managed', enforcement: 'report_only' }),
      definition_json: JSON.stringify({
        schemaVersion: 'authrim-agent-baseline-v1',
        taskSet: { id: 'task-set', version: 1, digest: 'x'.repeat(32) },
        configurationProfile: configurationProfile(),
      }),
      definition_digest: 'baseline-definition-digest',
      baseline_status: 'active',
      baseline_created_by: 'platform-admin',
      baseline_created_at: 1,
    });
    const response = await request(
      '/api/admin/agent-baselines/assignments/assignment-1/exceptions',
      'POST',
      {
        fields: ['client-metadata.client_name'],
        reason: 'Temporary exception',
        expires_at: Date.now() + 60_000,
      }
    );
    expect(response.status).toBe(403);
    expect(adapter.batch).not.toHaveBeenCalled();
  });

  it('does not treat a platform role name as template publish authorization', async () => {
    authContext = { ...authContext, roles: ['platform_admin'], permissions: [] };
    const response = await request('/api/admin/agent-templates');
    expect(response.status).toBe(403);
  });

  it('evaluates drift from a trusted platform read and ignores a caller digest', async () => {
    adapter.queryOne.mockResolvedValue({
      assignment_id: 'assignment-1',
      baseline_id: 'baseline-1',
      baseline_version: 1,
      tenant_id: 'tenant-1',
      source_bulk_plan_id: 'bulk-1',
      source_bulk_plan_version: 1,
      assigned_by: 'platform-admin',
      assigned_at: 1,
      last_evaluated_at: null,
      drift_status: 'unknown',
      drift_digest: null,
      control_tenant_id: 'control',
      baseline_name: 'Client baseline',
      baseline_origin_kind: 'managed:report_only',
      baseline_metadata_json: JSON.stringify({ mode: 'managed', enforcement: 'report_only' }),
      definition_json: JSON.stringify({
        schemaVersion: 'authrim-agent-baseline-v1',
        taskSet: { id: 'task-set', version: 1, digest: 'x'.repeat(32) },
        configurationProfile: configurationProfile(),
      }),
      definition_digest: 'baseline-definition-digest',
      baseline_status: 'active',
      baseline_created_by: 'platform-admin',
      baseline_created_at: 1,
    });
    const response = await request(
      '/api/admin/agent-baselines/assignments/assignment-1/evaluate',
      'POST',
      { current_digest: 'attacker-controlled' }
    );
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({
      drift_status: 'drifted',
      drift_fields: ['client-metadata.client_name'],
    });
    expect(reader.readCurrent).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: 'tenant-1' })
    );
    expect(JSON.stringify(adapter.batch.mock.calls)).not.toContain('attacker-controlled');
  });

  it('queues one remediation Bulk Plan for an opted-in managed drift digest', async () => {
    adapter.queryOne.mockResolvedValue({
      assignment_id: 'assignment-1',
      baseline_id: 'baseline-1',
      baseline_version: 1,
      tenant_id: 'tenant-1',
      source_bulk_plan_id: 'bulk-1',
      source_bulk_plan_version: 1,
      assigned_by: 'platform-admin',
      assigned_at: 1,
      last_evaluated_at: null,
      drift_status: 'unknown',
      drift_digest: null,
      remediation_bulk_plan_id: null,
      remediation_bulk_plan_version: null,
      remediation_drift_digest: null,
      remediation_requested_at: null,
      control_tenant_id: 'control',
      baseline_name: 'Client baseline',
      baseline_origin_kind: 'managed:standard_auto_remediation',
      baseline_metadata_json: JSON.stringify({
        mode: 'managed',
        enforcement: 'standard_auto_remediation',
      }),
      definition_json: JSON.stringify({
        schemaVersion: 'authrim-agent-baseline-v1',
        taskSet: { id: 'task-set', version: 1, digest: 'x'.repeat(32) },
        configurationProfile: configurationProfile(),
      }),
      definition_digest: 'baseline-definition-digest',
      baseline_status: 'active',
      baseline_created_by: 'platform-admin',
      baseline_created_at: 1,
    });
    const response = await request(
      '/api/admin/agent-baselines/assignments/assignment-1/evaluate',
      'POST'
    );
    expect(response.status).toBe(200);
    const body = await response.json<{
      drift_status: string;
      remediation: { status: string; bulk_plan_id: string };
    }>();
    expect(body).toMatchObject({ drift_status: 'drifted', remediation: { status: 'queued' } });
    expect(body.remediation.bulk_plan_id).toMatch(/^abp_baseline_/u);
    expect(audit.prepare).toHaveBeenCalledWith(
      adapter,
      expect.objectContaining({
        action: 'agent.baseline.remediation_requested',
        tenantId: 'control',
      }),
      expect.anything()
    );
  });

  describe('the copies of a template', () => {
    const templateRow = (sourceTenantId: string) => ({
      id: 'template-1',
      version: 1,
      tenant_id: sourceTenantId,
      origin_kind: 'task_set',
      metadata_json: JSON.stringify({
        template_type: 'task_set',
        source_object_id: 'obj-1',
        source_object_version: 1,
      }),
      definition_json: '{}',
      definition_digest: 'digest',
      status: 'active',
      created_by: 'someone',
      created_at: 1,
    });

    it('lists them for the tenant that published the template', async () => {
      adapter.queryOne.mockResolvedValue(templateRow('control'));
      adapter.query.mockResolvedValue([]);

      const response = await request('/api/admin/agent-templates/template-1/1/copies');

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ copies: [] });
    });

    it('does not list them for a template of another tenant, whatever its ID', async () => {
      adapter.queryOne.mockResolvedValue(templateRow('another-tenant'));
      adapter.query.mockResolvedValue([
        {
          id: 'copy-1',
          source_template_id: 'template-1',
          tenant_id: 'victim',
          metadata_json: '{}',
        },
      ]);

      const response = await request('/api/admin/agent-templates/template-1/1/copies');

      expect(response.status).toBe(404);
      expect(adapter.query).not.toHaveBeenCalled();
    });

    it('does not copy a template of another tenant', async () => {
      adapter.queryOne.mockResolvedValue(templateRow('another-tenant'));

      const response = await request('/api/admin/agent-templates/template-1/1/copies', 'POST', {
        target_tenant_ids: ['control'],
        bulk_plan_id: 'plan-1',
        bulk_plan_version: 1,
      });

      expect([404, 400]).toContain(response.status);
      expect(adapter.batch).not.toHaveBeenCalled();
    });
  });
});
