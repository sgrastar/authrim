import {
  buildRegistrationFlowEditor,
  defaultRegistrationFlowSpec,
} from '@authrim/ar-lib-core/types/registration-flow-graph';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AdminAuthContext, DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  AuditLogDeliveryError,
  ClientRepository,
  buildLoginFlowEditor,
  defaultLoginFlowSpec,
} from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';
import { adminTenantFlowPresetsHandler } from '../tenant-service-flow-presets';
import { ensureDefaultScreensIn } from '../admin-screens';
import {
  adminFlowProtectionHandler,
  adminRpServiceFlowGetHandler,
  adminRpServiceFlowPutHandler,
} from '../admin-flows';
import type { SQLiteDatabase } from './test-sqlite';

const context = vi.hoisted(() => ({
  db: undefined as DatabaseAdapter | undefined,
  beforeBatch: undefined as (() => Promise<void>) | undefined,
  auditFailure: undefined as Error | undefined,
}));
// Only external context/audit/compatibility boundaries are replaced. Handlers, permissions,
// validation, publication, CAS and rollback all use the migrated SQLite schema.
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  getTenantIdFromContext: () => 'target',
  createAuthContextFromHono: () => ({ coreAdapter: context.db }),
  getTenantMetadataContextFromHono: () => ({ tenantId: 'target', coreDb: context.db }),
}));
vi.mock('../admin-operation-audit', () => ({
  recordAdminOperationAudit: async () => {
    if (context.auditFailure) throw context.auditFailure;
  },
}));
vi.mock('../lite-mode-guard', () => ({
  runLiteGuardedWrite: async (_c: unknown, _id: unknown, input: { write(): Promise<Response> }) =>
    input.write(),
}));
const opened: SQLiteDatabase[] = [];
afterEach(() => {
  for (const db of opened.splice(0)) db.close();
  context.beforeBatch = undefined;
  context.auditFailure = undefined;
});
async function setup() {
  const { db, adapter } = openCoreStore('target');
  opened.push(db);
  context.db = {
    ...adapter,
    batch: async (statements) => {
      const hook = context.beforeBatch;
      context.beforeBatch = undefined;
      await hook?.();
      return adapter.batch(statements);
    },
  };
  await ensureDefaultScreensIn(adapter, 'target');
  await new ClientRepository(adapter, 'target').create({
    client_id: 'new-rp',
    client_name: 'New app',
    redirect_uris: ['https://target.example/callback'],
    token_endpoint_auth_method: 'none',
  });
  const app = new Hono<{ Bindings: Env; Variables: { adminAuth: AdminAuthContext } }>();
  app.use('*', async (c, next) => {
    c.set('adminAuth', {
      userId: 'admin',
      authMethod: 'bearer',
      roles: ['ar_super_admin'],
      globalRoles: c.req.header('X-Tenant-Only') ? [] : ['ar_super_admin'],
      permissions: ['*'],
      globalPermissions: [],
      tenantScope: c.req.header('X-Tenant-Only') ? ['target'] : ['*'],
    } as AdminAuthContext);
    await next();
  });
  app.get('/tenant-flow-presets', (c) => adminTenantFlowPresetsHandler(c as never));
  app.get('/clients/:id/service-flow', (c) => adminRpServiceFlowGetHandler(c as never));
  app.put('/clients/:id/service-flow', (c) => adminRpServiceFlowPutHandler(c as never));
  app.patch('/flows/:id/protection', (c) => adminFlowProtectionHandler(c as never));
  const send = (path: string, method: string, body?: unknown, tenantOnly = false) =>
    app.request(
      path,
      {
        method,
        headers: {
          'Content-Type': 'application/json',
          ...(tenantOnly ? { 'X-Tenant-Only': '1' } : {}),
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      },
      {}
    );
  return { db, adapter, send };
}
describe('protected RP flow HTTP contract on real SQL', () => {
  it('keeps registration versions and protection independent from login', async () => {
    const { send } = await setup();
    const login = buildLoginFlowEditor(defaultLoginFlowSpec());
    const registration = buildRegistrationFlowEditor(defaultRegistrationFlowSpec());
    const put = (kind: string, editor: unknown, version: string | null) =>
      send(`/clients/new-rp/service-flow?kind=${kind}`, 'PUT', {
        editor,
        expected_version_id: version,
      });
    const loginResponse = await put('login', login, null);
    expect(loginResponse.status).toBe(200);
    const signupResponse = await put('registration', registration, null);
    expect(signupResponse.status).toBe(200);
    const signup = await signupResponse.json<{ service_flow: { version_id: string } }>();
    const loginSaved = await loginResponse.json<{ service_flow: { version_id: string } }>();
    expect(signup.service_flow.version_id).not.toBe(loginSaved.service_flow.version_id);
    expect((await put('other', login, null)).status).toBe(400);
    expect((await put('registration', login, signup.service_flow.version_id)).status).toBe(400);
    expect(
      (await put('registration', registration, loginSaved.service_flow.version_id)).status
    ).toBe(409);
    expect(
      (
        await send('/flows/rp-service%3Atarget%3Anew-rp%3Aregistration/protection', 'PATCH', {
          read_only: true,
        })
      ).status
    ).toBe(200);
    expect((await put('registration', registration, signup.service_flow.version_id)).status).toBe(
      403
    );
    expect((await put('login', login, loginSaved.service_flow.version_id)).status).toBe(200);
    const read = await (
      await send('/clients/new-rp/service-flow?kind=registration', 'GET')
    ).json<{ service_flow: { version_id: string; read_only: boolean } }>();
    expect(read.service_flow.version_id).toBe(signup.service_flow.version_id);
    expect(read.service_flow.read_only).toBe(true);
  });
  it('answers a server error, not a stale save, when a saved flow cannot be recorded', async () => {
    const { send } = await setup();
    context.auditFailure = new AuditLogDeliveryError(
      'admin_audit_write_failed',
      'rp_service_flow_save',
      'target'
    );
    const response = await send('/clients/new-rp/service-flow', 'PUT', {
      editor: buildLoginFlowEditor(defaultLoginFlowSpec()),
      expected_version_id: null,
    });
    expect(response.status).toBe(500);
  });
  it('publishes an RP definition, locks it, refuses tenant unlock and editing, then lets the platform unlock and save', async () => {
    const { send, adapter } = await setup();
    const editor = buildLoginFlowEditor(defaultLoginFlowSpec());
    const created = await send('/clients/new-rp/service-flow', 'PUT', {
      editor,
      expected_version_id: null,
    });
    expect(created.status).toBe(200);
    const initial = await created.json<{ service_flow: { version_id: string } }>();
    const id = 'rp-service:target:new-rp';
    expect(
      (await send(`/flows/${encodeURIComponent(id)}/protection`, 'PATCH', { read_only: true }))
        .status
    ).toBe(200);
    const choices = await send('/tenant-flow-presets?source_tenant_id=target', 'GET');
    expect(choices.status).toBe(200);
    expect(
      (await choices.json<{ flows: Array<{ client_id: string; is_builtin: number }> }>()).flows
    ).toEqual([expect.objectContaining({ client_id: 'new-rp', is_builtin: 1 })]);
    expect(
      (await send('/tenant-flow-presets?source_tenant_id=target', 'GET', undefined, true)).status
    ).toBe(403);
    const read = await (
      await send('/clients/new-rp/service-flow', 'GET')
    ).json<{ service_flow: { read_only: boolean; flow_id: string } }>();
    expect(read.service_flow).toMatchObject({ read_only: true, flow_id: id });
    expect(
      (
        await send(
          `/flows/${encodeURIComponent(id)}/protection`,
          'PATCH',
          { read_only: false },
          true
        )
      ).status
    ).toBe(403);
    expect(
      (
        await send('/clients/new-rp/service-flow', 'PUT', {
          editor,
          expected_version_id: initial.service_flow.version_id,
        })
      ).status
    ).toBe(403);
    await new ClientRepository(adapter, 'target').update('new-rp', {
      redirect_uris: ['https://individual.example/callback'],
    });
    expect(
      (await send(`/flows/${encodeURIComponent(id)}/protection`, 'PATCH', { read_only: false }))
        .status
    ).toBe(200);
    expect(
      (
        await send('/clients/new-rp/service-flow', 'PUT', {
          editor,
          expected_version_id: initial.service_flow.version_id,
        })
      ).status
    ).toBe(200);
    expect(
      await adapter.query("SELECT id FROM flow_versions WHERE tenant_id='target'")
    ).toHaveLength(2);
  });
  it('rolls back an entire RP save when the platform locks the definition immediately before its batch', async () => {
    const { send, adapter } = await setup();
    const editor = buildLoginFlowEditor(defaultLoginFlowSpec());
    const response = await send('/clients/new-rp/service-flow', 'PUT', {
      editor,
      expected_version_id: null,
    });
    const initial = await response.json<{ service_flow: { version_id: string } }>();
    context.beforeBatch = async () => {
      await adapter.execute(
        "UPDATE flows SET is_builtin=1 WHERE tenant_id='target' AND client_id='new-rp'"
      );
    };
    const blocked = await send('/clients/new-rp/service-flow', 'PUT', {
      editor,
      expected_version_id: initial.service_flow.version_id,
    });
    expect(blocked.status).toBe(403);
    expect(
      await adapter.query("SELECT id FROM flow_versions WHERE tenant_id='target'")
    ).toHaveLength(1);
  });
});
