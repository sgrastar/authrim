import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import { ADMIN_PERMISSIONS } from '@authrim/ar-lib-core';
import { app as managementApp } from '../index';
import {
  ADMIN_ROUTE_ACCESS_RULES,
  enforceDeclaredAdminRouteAccess,
  findAdminRouteAccessRule,
  registerDeclaredAdminRouteAccessMiddleware,
} from '../admin-route-access';

const ROUTE_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']);

function createHarness(permissions: string[], roles: string[] = []) {
  const app = new Hono<{
    Bindings: Env;
    Variables: { adminAuth?: AdminAuthContext };
  }>();

  app.use('*', async (c, next) => {
    c.set('adminAuth', {
      userId: 'admin-1',
      authMethod: 'machine_access_token',
      actorType: 'machine',
      tenantId: 'tenant-a',
      roles,
      permissions,
      hierarchyLevel: 0,
      mfaVerified: false,
    });
    await next();
  });

  registerDeclaredAdminRouteAccessMiddleware(app);

  app.get('/api/admin/users', (c) => c.json({ ok: true }));
  app.get('/api/admin/platform/settings/login-entry', (c) => c.json({ ok: true }));
  app.get('/api/admin/identity-mapping/history', (c) => c.json({ ok: true }));
  app.get('/api/admin/identity-mapping/failures', (c) => c.json({ ok: true }));
  app.post('/api/admin/platform/identity-mapping/preview-default', (c) => c.json({ ok: true }));
  app.post('/api/admin/identity-mapping/history/history-1/restore', (c) => c.json({ ok: true }));
  app.get('/api/admin/investigations/subjects/subject-1/status', (c) => c.json({ ok: true }));
  app.get('/api/admin/email-deliveries', (c) => c.json({ ok: true }));
  app.get('/api/admin/check-resource-types', (c) => c.json({ ok: true }));
  app.get('/api/admin/check-resource-types/documents', (c) => c.json({ ok: true }));
  app.put('/api/admin/check-resource-types/documents', (c) => c.json({ ok: true }));
  app.delete('/api/admin/check-resource-types/documents', (c) => c.json({ ok: true }));
  app.get('/api/admin/check-resources', (c) => c.json({ ok: true }));
  app.post('/api/admin/check-resources', (c) => c.json({ ok: true }));
  app.get('/api/admin/users/user-1/email-deliveries', (c) => c.json({ ok: true }));
  app.get('/api/admin/users/user-1/support-context', (c) => c.json({ ok: true }));
  app.put('/api/admin/users/user-1/support-context', (c) => c.json({ ok: true }));
  app.get('/api/admin/users/user-1/legal-holds', (c) => c.json({ ok: true }));
  app.post('/api/admin/users/user-1/legal-holds', (c) => c.json({ ok: true }));
  app.post('/api/admin/users/user-1/legal-holds/hold-1/release', (c) => c.json({ ok: true }));
  app.get('/api/admin/users/user-1/assurance', (c) => c.json({ ok: true }));
  app.post('/api/admin/users/user-1/assurance/evidence', (c) => c.json({ ok: true }));
  app.post('/api/admin/users/user-1/assurance/evidence/ev-1/revoke', (c) => c.json({ ok: true }));
  app.delete('/api/admin/users/user-1', (c) => c.json({ ok: true }));
  app.post('/api/admin/users/user-1/passkey-enrolment-links', (c) => c.json({ ok: true }));
  app.get('/api/admin/users/user-1/passkey-enrolment-links/current', (c) => c.json({ ok: true }));
  app.delete('/api/admin/users/user-1/passkey-enrolment-links/current', (c) =>
    c.json({ ok: true })
  );
  app.post('/api/admin/users/user-1/totp/reset', (c) => c.json({ ok: true }));
  app.delete('/api/admin/users/user-1/roles/assignment-1', (c) => c.json({ ok: true }));
  app.put('/api/admin/settings', (c) => c.json({ ok: true }));
  app.get('/api/admin/settings/agent', (c) => c.json({ ok: true }));
  app.patch('/api/admin/tenants/tenant-a/settings/assurance', (c) => c.json({ ok: true }));
  app.patch('/api/admin/tenants/tenant-a/settings/security', (c) => c.json({ ok: true }));
  app.patch('/api/admin/tenants/tenant-a/settings/tokens', (c) => c.json({ ok: true }));
  app.patch('/api/admin/tenants/tenant-a/settings/oauth', (c) => c.json({ ok: true }));
  app.patch('/api/admin/tenants/tenant-a/settings/session', (c) => c.json({ ok: true }));
  app.patch('/api/admin/tenants/tenant-a/settings/login-ui', (c) => c.json({ ok: true }));
  app.post('/api/admin/tenants/tenant-a/clone', (c) => c.json({ ok: true }));
  app.get('/api/admin/tenants/tenant-a/invitations', (c) => c.json({ ok: true }));
  app.post('/api/admin/tenants/tenant-a/invitations', (c) => c.json({ ok: true }));
  app.delete('/api/admin/tenants/tenant-a/invitations/invitation-1', (c) => c.json({ ok: true }));
  app.get('/api/admin/tenants/tenant-a/runtime-profiles', (c) => c.json({ ok: true }));
  app.post('/api/admin/clients', (c) => c.json({ ok: true }));
  app.put('/api/admin/clients/client-1', (c) => c.json({ ok: true }));
  app.post('/api/admin/clients/client-1/regenerate-secret', (c) => c.json({ ok: true }));
  app.get('/api/admin/admin-invitations', (c) => c.json({ ok: true }));
  app.post('/api/admin/admin-invitations', (c) => c.json({ ok: true }));
  app.post('/api/admin/admin-invitations/invitation-1/resend', (c) => c.json({ ok: true }));
  app.delete('/api/admin/admin-invitations/invitation-1', (c) => c.json({ ok: true }));
  app.post('/api/admin/policies/simulate', (c) => c.json({ ok: true }));
  app.post('/api/admin/flows/flow-1/validate', (c) => c.json({ ok: true }));
  app.post('/api/admin/flows/flow-1/compile', (c) => c.json({ ok: true }));
  app.post('/api/admin/flows/flow-1/publish', (c) => c.json({ ok: true }));
  app.get('/api/admin/agent-grants/eligible-permissions', (c) => c.json({ ok: true }));
  app.post('/api/admin/agent-login-handoffs/alh_test/approve', (c) => c.json({ ok: true }));
  app.post('/api/admin/undocumented', (c) => c.json({ ok: true }));
  app.get('/api/admin/client-trust-policies', (c) => c.json({ ok: true }));
  app.put('/api/admin/client-trust-policies', (c) => c.json({ ok: true }));
  app.get('/api/admin/sign-in-confirmation-policies', (c) => c.json({ ok: true }));
  app.put('/api/admin/sign-in-confirmation-policies', (c) => c.json({ ok: true }));
  app.get('/api/admin/tenants/tenant-a/directory-auth/overview', (c) => c.json({ ok: true }));
  app.get('/api/admin/tenants/tenant-a/directory-connectors', (c) => c.json({ ok: true }));
  app.put('/api/admin/tenants/tenant-a/directory-connectors', (c) => c.json({ ok: true }));
  app.post('/api/admin/tenants/tenant-a/directory-auth/migration/campaigns', (c) =>
    c.json({ ok: true })
  );
  app.post('/api/admin/tenants/tenant-a/directory-auth/compliance/evidence-exports', (c) =>
    c.json({ ok: true })
  );
  app.get(
    '/api/admin/tenants/tenant-a/directory-auth/compliance/evidence-exports/daex_1/download',
    (c) => c.json({ ok: true })
  );
  app.get('/api/admin/tenants/tenant-a/directory-auth/support/bundles/dasb_1/download', (c) =>
    c.json({ ok: true })
  );
  app.post('/api/admin/tenants/tenant-a/directory-auth/maintenance/cleanup', (c) =>
    c.json({ ok: true })
  );
  app.post('/api/admin/platform/control-plane/capacity/preview', (c) => c.json({ ok: true }));
  app.post('/api/admin/platform/control-plane/capacity/requests', (c) => c.json({ ok: true }));
  app.post('/api/admin/platform/control-plane/operations/operation-1/retry-step', (c) =>
    c.json({ ok: true })
  );
  app.post('/api/admin/platform/control-plane/lookup-hmac/rotations', (c) => c.json({ ok: true }));
  app.get('/api/admin/tenant-backups/operation-1', (c) => c.json({ ok: true }));
  app.post('/api/admin/tenant-backups/exports', (c) => c.json({ ok: true }));

  return app;
}

describe('declared admin route access', () => {
  it('asks for the settings permission on the refused-wallet record, not just a sign-in', () => {
    const path = '/api/admin/me/wallet-credentials/refusals';
    expect(findAdminRouteAccessRule('GET', path)?.permissions).toEqual([
      ADMIN_PERMISSIONS.SETTINGS_READ,
    ]);
    expect(findAdminRouteAccessRule('DELETE', path)?.permissions).toEqual([
      ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ]);
    expect(findAdminRouteAccessRule('POST', `${path}/capture`)?.permissions).toEqual([
      ADMIN_PERMISSIONS.SETTINGS_WRITE,
    ]);
    // The administrator's own credential routes beside it stay open to any signed-in admin.
    expect(
      findAdminRouteAccessRule('POST', '/api/admin/me/wallet-credentials/cred-1/revoke')
    ).toMatchObject({ authenticated: true });
    expect(
      findAdminRouteAccessRule('POST', '/api/admin/me/wallet-credentials/haip-offer')
    ).toMatchObject({ authenticated: true });
  });

  it('admits a machine on the settings read permission alone for platform settings reads, not on write', async () => {
    const path = '/api/admin/platform/settings/login-entry';
    expect((await createHarness([ADMIN_PERMISSIONS.SETTINGS_READ]).request(path)).status).toBe(200);
    expect((await createHarness([ADMIN_PERMISSIONS.SETTINGS_WRITE]).request(path)).status).toBe(
      403
    );
  });

  it('declares history reads and lets the restore handler select the exact write permission', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.SETTINGS_READ]);
    const settingsWriter = createHarness([ADMIN_PERMISSIONS.SETTINGS_WRITE]);
    const clientWriter = createHarness([ADMIN_PERMISSIONS.CLIENTS_UPDATE]);
    const path = '/api/admin/identity-mapping/history/history-1/restore';
    expect((await reader.request('/api/admin/identity-mapping/history')).status).toBe(200);
    expect((await reader.request('/api/admin/identity-mapping/failures')).status).toBe(200);
    expect((await clientWriter.request('/api/admin/identity-mapping/failures')).status).toBe(403);
    const platformPreview = '/api/admin/platform/identity-mapping/preview-default';
    expect((await reader.request(platformPreview, { method: 'POST' })).status).toBe(200);
    expect((await clientWriter.request(platformPreview, { method: 'POST' })).status).toBe(403);
    expect((await reader.request(path, { method: 'POST' })).status).toBe(403);
    expect((await settingsWriter.request(path, { method: 'POST' })).status).toBe(200);
    expect((await clientWriter.request(path, { method: 'POST' })).status).toBe(200);
    expect((await clientWriter.request('/api/admin/identity-mapping/history')).status).toBe(403);
  });

  it('requires backup read access for inspection and backup management access for mutations', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.BACKUPS_READ]);
    const manager = createHarness([ADMIN_PERMISSIONS.BACKUPS_MANAGE]);

    await expect(reader.request('/api/admin/tenant-backups/operation-1')).resolves.toMatchObject({
      status: 200,
    });
    await expect(
      reader.request('/api/admin/tenant-backups/exports', { method: 'POST' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      manager.request('/api/admin/tenant-backups/exports', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
  });

  it('restricts global R2 schedules and metrics to platform admin roles', () => {
    expect(findAdminRouteAccessRule('GET', '/api/admin/jobs/schedules')).toMatchObject({
      roles: ['ar_super_admin'],
    });
    expect(
      findAdminRouteAccessRule('GET', '/api/admin/jobs/schedules')?.permissions
    ).toBeUndefined();
  });
  it('fails closed when an admin route has no declaration', async () => {
    const app = createHarness([ADMIN_PERMISSIONS.ALL]);
    const response = await app.request('/api/admin/undocumented', { method: 'POST' });
    const body: { error: string } = await response.json();

    expect(response.status).toBe(403);
    expect(body.error).toBe('insufficient_permissions');
  });

  it('requires Admin user read access for invitation reads and both write permissions for changes', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.ADMIN_USERS_READ]);
    const partialWriter = createHarness([ADMIN_PERMISSIONS.ADMIN_USERS_WRITE]);
    const writer = createHarness([
      ADMIN_PERMISSIONS.ADMIN_USERS_WRITE,
      ADMIN_PERMISSIONS.ADMIN_ROLES_WRITE,
    ]);

    await expect(reader.request('/api/admin/admin-invitations')).resolves.toMatchObject({
      status: 200,
    });
    await expect(
      reader.request('/api/admin/admin-invitations', { method: 'POST' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      partialWriter.request('/api/admin/admin-invitations', { method: 'POST' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      writer.request('/api/admin/admin-invitations', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      writer.request('/api/admin/admin-invitations/invitation-1/resend', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      writer.request('/api/admin/admin-invitations/invitation-1', { method: 'DELETE' })
    ).resolves.toMatchObject({ status: 200 });
  });

  it('lets a tenant Admin reach tenant invitations and runtime profiles without platform roles', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.USERS_READ, ADMIN_PERMISSIONS.SETTINGS_READ]);
    const partialWriter = createHarness([ADMIN_PERMISSIONS.USERS_WRITE]);
    const writer = createHarness([ADMIN_PERMISSIONS.USERS_WRITE, ADMIN_PERMISSIONS.ROLES_WRITE]);
    const invitations = '/api/admin/tenants/tenant-a/invitations';

    await expect(reader.request(invitations)).resolves.toMatchObject({ status: 200 });
    // An invitation can carry a role, so changing one needs role-assignment authority too.
    await expect(reader.request(invitations, { method: 'POST' })).resolves.toMatchObject({
      status: 403,
    });
    await expect(partialWriter.request(invitations, { method: 'POST' })).resolves.toMatchObject({
      status: 403,
    });
    await expect(writer.request(invitations, { method: 'POST' })).resolves.toMatchObject({
      status: 200,
    });
    await expect(
      partialWriter.request(`${invitations}/invitation-1`, { method: 'DELETE' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      writer.request(`${invitations}/invitation-1`, { method: 'DELETE' })
    ).resolves.toMatchObject({ status: 200 });

    const profiles = '/api/admin/tenants/tenant-a/runtime-profiles';
    await expect(reader.request(profiles)).resolves.toMatchObject({ status: 200 });
    await expect(writer.request(profiles)).resolves.toMatchObject({ status: 403 });
  });

  it('enforces declared read/write/delete permissions before the handler runs', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.USERS_READ, ADMIN_PERMISSIONS.SETTINGS_READ]);
    const userWriter = createHarness([ADMIN_PERMISSIONS.USERS_DELETE]);
    const userUpdater = createHarness([ADMIN_PERMISSIONS.USERS_WRITE]);
    const settingsWriter = createHarness([ADMIN_PERMISSIONS.SETTINGS_WRITE]);

    const readUsers = await reader.request('/api/admin/users');
    const deniedDeleteUser = await reader.request('/api/admin/users/user-1', {
      method: 'DELETE',
    });
    const allowedDeleteUser = await userWriter.request('/api/admin/users/user-1', {
      method: 'DELETE',
    });
    const deniedTotpReset = await reader.request('/api/admin/users/user-1/totp/reset', {
      method: 'POST',
    });
    const allowedTotpReset = await userUpdater.request('/api/admin/users/user-1/totp/reset', {
      method: 'POST',
    });
    const deniedUpdateSettings = await reader.request('/api/admin/settings', {
      method: 'PUT',
    });
    const allowedUpdateSettings = await settingsWriter.request('/api/admin/settings', {
      method: 'PUT',
    });

    expect(readUsers.status).toBe(200);
    expect(deniedDeleteUser.status).toBe(403);
    expect(allowedDeleteUser.status).toBe(200);
    expect(deniedTotpReset.status).toBe(403);
    expect(allowedTotpReset.status).toBe(200);
    expect(deniedUpdateSettings.status).toBe(403);
    expect(allowedUpdateSettings.status).toBe(200);
  });

  it('opens passkey enrolment links with the users write permission, never the delete permission', async () => {
    const links = '/api/admin/users/user-1/passkey-enrolment-links';
    const reader = createHarness([ADMIN_PERMISSIONS.USERS_READ]);
    const writer = createHarness([ADMIN_PERMISSIONS.USERS_WRITE]);
    const deleter = createHarness([ADMIN_PERMISSIONS.USERS_DELETE]);

    // Reading the state needs the read permission.
    expect((await reader.request(`${links}/current`)).status).toBe(200);
    expect((await writer.request(`${links}/current`)).status).toBe(403);
    expect((await deleter.request(`${links}/current`)).status).toBe(403);
    // Issuing and revoking need write; read alone and delete alone are refused.
    expect((await reader.request(links, { method: 'POST' })).status).toBe(403);
    expect((await deleter.request(links, { method: 'POST' })).status).toBe(403);
    expect((await writer.request(links, { method: 'POST' })).status).toBe(200);
    expect((await reader.request(`${links}/current`, { method: 'DELETE' })).status).toBe(403);
    expect((await deleter.request(`${links}/current`, { method: 'DELETE' })).status).toBe(403);
    expect((await writer.request(`${links}/current`, { method: 'DELETE' })).status).toBe(200);
  });

  it('keeps support context and legal holds behind their dedicated permissions', async () => {
    const userReader = createHarness([ADMIN_PERMISSIONS.USERS_READ]);
    const supportReader = createHarness([ADMIN_PERMISSIONS.ACCOUNT_SUPPORT_CONTEXT_READ]);
    const supportWriter = createHarness([ADMIN_PERMISSIONS.ACCOUNT_SUPPORT_CONTEXT_WRITE]);
    const holdReader = createHarness([ADMIN_PERMISSIONS.ACCOUNT_LEGAL_HOLDS_READ]);
    const holdWriter = createHarness([ADMIN_PERMISSIONS.ACCOUNT_LEGAL_HOLDS_WRITE]);

    await expect(
      userReader.request('/api/admin/users/user-1/support-context')
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      supportReader.request('/api/admin/users/user-1/support-context')
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      supportReader.request('/api/admin/users/user-1/support-context', { method: 'PUT' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      supportWriter.request('/api/admin/users/user-1/support-context', { method: 'PUT' })
    ).resolves.toMatchObject({ status: 200 });

    await expect(userReader.request('/api/admin/users/user-1/legal-holds')).resolves.toMatchObject({
      status: 403,
    });
    await expect(holdReader.request('/api/admin/users/user-1/legal-holds')).resolves.toMatchObject({
      status: 200,
    });
    await expect(
      holdReader.request('/api/admin/users/user-1/legal-holds', { method: 'POST' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      holdWriter.request('/api/admin/users/user-1/legal-holds', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      holdWriter.request('/api/admin/users/user-1/legal-holds/hold-1/release', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
  });

  it('keeps identity assurance behind its own permissions', async () => {
    const userWriter = createHarness([ADMIN_PERMISSIONS.USERS_READ, ADMIN_PERMISSIONS.USERS_WRITE]);
    const reader = createHarness([ADMIN_PERMISSIONS.ACCOUNT_ASSURANCE_READ]);
    const writer = createHarness([ADMIN_PERMISSIONS.ACCOUNT_ASSURANCE_WRITE]);
    const path = '/api/admin/users/user-1/assurance';
    expect((await userWriter.request(path)).status).toBe(403);
    expect((await reader.request(path)).status).toBe(200);
    for (const write of [`${path}/evidence`, `${path}/evidence/ev-1/revoke`]) {
      expect((await userWriter.request(write, { method: 'POST' })).status, write).toBe(403);
      expect((await reader.request(write, { method: 'POST' })).status, write).toBe(403);
      expect((await writer.request(write, { method: 'POST' })).status, write).toBe(200);
    }
  });

  it('gates the status-only investigation read on the status permission, which users:read includes', async () => {
    const path = '/api/admin/investigations/subjects/subject-1/status';
    expect(findAdminRouteAccessRule('GET', path)?.permissions).toEqual([
      ADMIN_PERMISSIONS.USERS_STATUS_READ,
    ]);
    expect(findAdminRouteAccessRule('POST', path)).toBeNull();

    const statusReader = createHarness([ADMIN_PERMISSIONS.USERS_STATUS_READ]);
    const userReader = createHarness([ADMIN_PERMISSIONS.USERS_READ]);
    const userWriter = createHarness([ADMIN_PERMISSIONS.USERS_WRITE]);
    const sessionReader = createHarness([ADMIN_PERMISSIONS.SESSIONS_READ]);
    expect((await statusReader.request(path)).status).toBe(200);
    expect((await userReader.request(path)).status).toBe(200);
    expect((await userWriter.request(path)).status).toBe(403);
    expect((await sessionReader.request(path)).status).toBe(403);
    // The status permission opens no user route that returns personal data.
    expect((await statusReader.request('/api/admin/users')).status).toBe(403);
  });

  it('uses the dedicated Agent settings permission ahead of the generic settings wildcard', async () => {
    expect(findAdminRouteAccessRule('GET', '/api/admin/settings/agent')?.permissions).toEqual([
      ADMIN_PERMISSIONS.AGENT_SETTINGS_READ,
    ]);

    const agentSettingsReader = createHarness([ADMIN_PERMISSIONS.AGENT_SETTINGS_READ]);
    const genericSettingsReader = createHarness([ADMIN_PERMISSIONS.SETTINGS_READ]);
    expect((await agentSettingsReader.request('/api/admin/settings/agent')).status).toBe(200);
    expect((await genericSettingsReader.request('/api/admin/settings/agent')).status).toBe(403);
  });

  it('uses dedicated control-plane permissions for setup machine operations', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.CONTROL_PLANE_READ]);
    const provisioner = createHarness([ADMIN_PERMISSIONS.CONTROL_PLANE_PROVISION]);
    const rotator = createHarness([ADMIN_PERMISSIONS.CONTROL_PLANE_ROTATE]);
    const legacyDatabaseWriter = createHarness([ADMIN_PERMISSIONS.DATABASE_CONNECTIONS_UPDATE]);

    expect(
      findAdminRouteAccessRule(
        'POST',
        '/api/admin/platform/control-plane/operations/operation-1/retry-step'
      )?.permissions
    ).toEqual([ADMIN_PERMISSIONS.CONTROL_PLANE_PROVISION]);
    await expect(
      reader.request('/api/admin/platform/control-plane/capacity/preview', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      provisioner.request('/api/admin/platform/control-plane/capacity/requests', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      provisioner.request('/api/admin/platform/control-plane/operations/operation-1/retry-step', {
        method: 'POST',
      })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      rotator.request('/api/admin/platform/control-plane/lookup-hmac/rotations', {
        method: 'POST',
      })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      legacyDatabaseWriter.request('/api/admin/platform/control-plane/capacity/requests', {
        method: 'POST',
      })
    ).resolves.toMatchObject({ status: 403 });
  });

  it('requires grant write permission for the grant eligibility helper', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.AGENT_GRANTS_READ]);
    const writer = createHarness([ADMIN_PERMISSIONS.AGENT_GRANTS_WRITE]);

    await expect(
      reader.request('/api/admin/agent-grants/eligible-permissions')
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      writer.request('/api/admin/agent-grants/eligible-permissions')
    ).resolves.toMatchObject({ status: 200 });

    expect(
      findAdminRouteAccessRule('GET', '/api/admin/agent-grants/eligible-permissions')?.permissions
    ).toEqual([ADMIN_PERMISSIONS.AGENT_GRANTS_WRITE]);
  });

  it('leaves the permission of central login-handoff approval to its handler', async () => {
    // An Admin Agent handoff needs Agent use, an administrator credential handoff only an Admin
    // session: the handler decides by the handoff's continuation (agent-login-handoffs tests).
    const reader = createHarness([ADMIN_PERMISSIONS.AGENT_GRANTS_READ]);
    const path = '/api/admin/agent-login-handoffs/alh_test/approve';

    await expect(reader.request(path, { method: 'POST' })).resolves.toMatchObject({ status: 200 });
    const rule = findAdminRouteAccessRule('POST', path);
    expect(rule?.authenticated).toBe(true);
    expect(rule?.permissions).toBeUndefined();
  });

  it('uses category-specific permissions for Agent-exposed tenant setting writes', async () => {
    const securityWriter = createHarness([ADMIN_PERMISSIONS.SETTINGS_SECURITY_UPDATE]);

    await expect(
      securityWriter.request('/api/admin/tenants/tenant-a/settings/security', { method: 'PATCH' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      securityWriter.request('/api/admin/tenants/tenant-a/settings/assurance', {
        method: 'PATCH',
      })
    ).resolves.toMatchObject({ status: 403 });
    expect(
      findAdminRouteAccessRule('PATCH', '/api/admin/tenants/tenant-a/settings/tokens')?.permissions
    ).toEqual([ADMIN_PERMISSIONS.SETTINGS_TOKEN_EXCHANGE_UPDATE]);
    expect(
      findAdminRouteAccessRule('PATCH', '/api/admin/tenants/tenant-a/settings/oauth')?.permissions
    ).toEqual([ADMIN_PERMISSIONS.SETTINGS_OAUTH_UPDATE]);
    expect(
      findAdminRouteAccessRule('PATCH', '/api/admin/tenants/tenant-a/settings/session')?.permissions
    ).toEqual([ADMIN_PERMISSIONS.SETTINGS_SESSION_UPDATE]);
    expect(
      findAdminRouteAccessRule('PATCH', '/api/admin/tenants/tenant-a/settings/login-ui')
        ?.permissions
    ).toEqual([ADMIN_PERMISSIONS.SETTINGS_LOGIN_UI_UPDATE]);
  });

  it('keeps tenant cloning on the platform-admin tenant administration boundary', async () => {
    const tenantWriter = createHarness([ADMIN_PERMISSIONS.SETTINGS_WRITE], ['ar_tenant_admin']);
    const lifecycleWriter = createHarness(
      [ADMIN_PERMISSIONS.TENANT_LIFECYCLE_STANDARD],
      ['ar_super_admin']
    );

    await expect(
      tenantWriter.request('/api/admin/tenants/tenant-a/clone', { method: 'POST' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      lifecycleWriter.request('/api/admin/tenants/tenant-a/clone', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });

    const rule = findAdminRouteAccessRule('POST', '/api/admin/tenants/tenant-a/clone');
    expect(rule?.permissions).toEqual([ADMIN_PERMISSIONS.TENANT_LIFECYCLE_STANDARD]);
    expect(rule?.roles).toBeUndefined();
  });

  it('uses operation-specific client, policy simulation, and Flow permissions', async () => {
    const clientUpdater = createHarness([ADMIN_PERMISSIONS.CLIENTS_UPDATE]);
    const simulator = createHarness([ADMIN_PERMISSIONS.POLICY_SIMULATE]);
    const flowValidator = createHarness([ADMIN_PERMISSIONS.FLOWS_VALIDATE]);
    const flowPublisher = createHarness([ADMIN_PERMISSIONS.FLOWS_PUBLISH]);

    expect(findAdminRouteAccessRule('POST', '/api/admin/clients')?.permissions).toEqual([
      ADMIN_PERMISSIONS.CLIENTS_CREATE,
    ]);

    await expect(
      clientUpdater.request('/api/admin/clients/client-1', { method: 'PUT' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      clientUpdater.request('/api/admin/clients', { method: 'POST' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      clientUpdater.request('/api/admin/clients/client-1/regenerate-secret', { method: 'POST' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      simulator.request('/api/admin/policies/simulate', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      flowValidator.request('/api/admin/flows/flow-1/validate', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      flowValidator.request('/api/admin/flows/flow-1/publish', { method: 'POST' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      flowPublisher.request('/api/admin/flows/flow-1/publish', { method: 'POST' })
    ).resolves.toMatchObject({ status: 200 });
  });

  it('reaches the specific RP service-flow rule before /api/admin/clients/* and keeps every declared rule reachable', async () => {
    const clientsOnly = createHarness([ADMIN_PERMISSIONS.CLIENTS_READ]);
    const clientsAndSettings = createHarness([
      ADMIN_PERMISSIONS.CLIENTS_READ,
      ADMIN_PERMISSIONS.SETTINGS_READ,
    ]);

    expect(
      findAdminRouteAccessRule('GET', '/api/admin/clients/client-1/service-flow')?.permissions
    ).toEqual([ADMIN_PERMISSIONS.CLIENTS_READ, ADMIN_PERMISSIONS.SETTINGS_READ]);

    expect(
      (await clientsOnly.request('/api/admin/clients/client-1/service-flow', { method: 'GET' }))
        .status
    ).toBe(403);
    expect(
      (
        await clientsAndSettings.request('/api/admin/clients/client-1/service-flow', {
          method: 'GET',
        })
      ).status
    ).not.toBe(403);

    for (const rule of ADMIN_ROUTE_ACCESS_RULES) {
      const samplePath = rule.pattern
        .replace(/:\w+/g, 'sample_id')
        .replace(/\/\*/g, '/wildcard_tail/subpath');
      let reached = false;
      for (const method of rule.methods) {
        const matched = findAdminRouteAccessRule(method, samplePath);
        if (matched === rule) {
          reached = true;
        } else if (!rule.pattern.endsWith('/*')) {
          // A specific route rule must never be swallowed by an earlier wildcard catch-all.
          expect(
            matched?.pattern.endsWith('/*') && matched.pattern !== rule.pattern,
            `${method} ${rule.pattern} shadowed by ${matched?.pattern}`
          ).toBe(false);
        }
      }
      expect(reached, `${rule.pattern} (${rule.description}) is completely unreachable`).toBe(true);
    }
  });

  it('keeps role assignment removal on roles write permission for existing admins', async () => {
    const app = createHarness([ADMIN_PERMISSIONS.ROLES_WRITE]);
    const response = await app.request('/api/admin/users/user-1/roles/assignment-1', {
      method: 'DELETE',
    });

    expect(response.status).toBe(200);
  });

  it('keeps the check resource registry on the end-user role permissions', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.ROLES_READ]);
    const writer = createHarness([ADMIN_PERMISSIONS.ROLES_WRITE]);
    const deleter = createHarness([ADMIN_PERMISSIONS.ROLES_DELETE]);
    const types = '/api/admin/check-resource-types';

    for (const path of [types, `${types}/documents`, '/api/admin/check-resources']) {
      expect((await reader.request(path)).status).toBe(200);
      expect((await writer.request(path)).status).toBe(403);
    }
    expect((await reader.request(`${types}/documents`, { method: 'PUT' })).status).toBe(403);
    expect((await writer.request(`${types}/documents`, { method: 'PUT' })).status).toBe(200);
    expect((await writer.request(`${types}/documents`, { method: 'DELETE' })).status).toBe(403);
    expect((await deleter.request(`${types}/documents`, { method: 'DELETE' })).status).toBe(200);
    // Registered resources are read only on the Admin API: no write is declared.
    expect((await writer.request('/api/admin/check-resources', { method: 'POST' })).status).toBe(
      403
    );
  });

  it('keeps email delivery diagnostics separate from ordinary user read access', async () => {
    const userReader = createHarness([ADMIN_PERMISSIONS.USERS_READ]);
    const deliveryReader = createHarness([ADMIN_PERMISSIONS.EMAIL_DELIVERIES_READ]);

    await expect(userReader.request('/api/admin/email-deliveries')).resolves.toMatchObject({
      status: 403,
    });
    await expect(
      userReader.request('/api/admin/users/user-1/email-deliveries')
    ).resolves.toMatchObject({ status: 403 });
    await expect(deliveryReader.request('/api/admin/email-deliveries')).resolves.toMatchObject({
      status: 200,
    });
    await expect(
      deliveryReader.request('/api/admin/users/user-1/email-deliveries')
    ).resolves.toMatchObject({ status: 200 });
  });

  it('enforces settings read and write permissions across trust and sign-in confirmation policy controls', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.SETTINGS_READ]);
    const writer = createHarness([ADMIN_PERMISSIONS.SETTINGS_WRITE]);

    await expect(reader.request('/api/admin/client-trust-policies')).resolves.toMatchObject({
      status: 200,
    });
    await expect(reader.request('/api/admin/sign-in-confirmation-policies')).resolves.toMatchObject(
      {
        status: 200,
      }
    );

    await expect(
      reader.request('/api/admin/client-trust-policies', { method: 'PUT' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      reader.request('/api/admin/sign-in-confirmation-policies', { method: 'PUT' })
    ).resolves.toMatchObject({ status: 403 });

    await expect(
      writer.request('/api/admin/client-trust-policies', { method: 'PUT' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      writer.request('/api/admin/sign-in-confirmation-policies', { method: 'PUT' })
    ).resolves.toMatchObject({ status: 200 });
  });

  it('keeps directory authentication tenant-scoped and permission-specific', async () => {
    const reader = createHarness([ADMIN_PERMISSIONS.DIRECTORY_AUTH_READ]);
    const writer = createHarness([ADMIN_PERMISSIONS.DIRECTORY_AUTH_WRITE]);
    const migrationWriter = createHarness([ADMIN_PERMISSIONS.DIRECTORY_AUTH_MIGRATION_WRITE]);
    const evidenceExporter = createHarness([
      ADMIN_PERMISSIONS.DIRECTORY_AUTH_EVIDENCE_EXPORT_CREATE,
    ]);
    const tenantAdmin = createHarness([], ['ar_tenant_admin']);

    await expect(
      reader.request('/api/admin/tenants/tenant-a/directory-auth/overview')
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      reader.request('/api/admin/tenants/tenant-a/directory-connectors')
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      reader.request('/api/admin/tenants/tenant-a/directory-connectors', { method: 'PUT' })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      writer.request('/api/admin/tenants/tenant-a/directory-connectors', { method: 'PUT' })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      reader.request('/api/admin/tenants/tenant-a/directory-auth/migration/campaigns', {
        method: 'POST',
      })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      migrationWriter.request('/api/admin/tenants/tenant-a/directory-auth/migration/campaigns', {
        method: 'POST',
      })
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      migrationWriter.request(
        '/api/admin/tenants/tenant-a/directory-auth/compliance/evidence-exports',
        {
          method: 'POST',
        }
      )
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      evidenceExporter.request(
        '/api/admin/tenants/tenant-a/directory-auth/compliance/evidence-exports',
        {
          method: 'POST',
        }
      )
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      reader.request(
        '/api/admin/tenants/tenant-a/directory-auth/compliance/evidence-exports/daex_1/download'
      )
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      evidenceExporter.request(
        '/api/admin/tenants/tenant-a/directory-auth/compliance/evidence-exports/daex_1/download'
      )
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      reader.request('/api/admin/tenants/tenant-a/directory-auth/support/bundles/dasb_1/download')
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      writer.request('/api/admin/tenants/tenant-a/directory-auth/support/bundles/dasb_1/download')
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      evidenceExporter.request('/api/admin/tenants/tenant-a/directory-auth/maintenance/cleanup', {
        method: 'POST',
      })
    ).resolves.toMatchObject({ status: 403 });
    await expect(
      tenantAdmin.request('/api/admin/tenants/tenant-a/directory-auth/maintenance/cleanup', {
        method: 'POST',
      })
    ).resolves.toMatchObject({ status: 200 });
  });

  it('keeps the production admin route table covered by declared access rules', () => {
    const routes = managementApp.routes
      .filter((route) => ROUTE_METHODS.has(route.method))
      .filter((route) => route.path.startsWith('/api/admin'));

    const uncoveredRoutes = routes
      .filter((route) => !findAdminRouteAccessRule(route.method, route.path))
      .map((route) => `${route.method} ${route.path}`)
      .sort();

    expect(routes.length).toBeGreaterThan(300);
    expect(uncoveredRoutes).toEqual([]);
  });

  it('exposes only the authenticated ingest handler on the public diagnostic log surface', () => {
    const routes = [
      ...new Set(
        managementApp.routes
          .filter((route) => ROUTE_METHODS.has(route.method))
          .filter((route) => route.path.startsWith('/api/v1/diagnostic-logs'))
          .map((route) => `${route.method} ${route.path.replace(/\/$/u, '')}`)
      ),
    ].sort();

    expect(routes).toEqual(['POST /api/v1/diagnostic-logs/ingest']);
  });

  it('keeps authenticated internal management routes covered by declared access rules', () => {
    const routes = managementApp.routes
      .filter((route) => ROUTE_METHODS.has(route.method))
      .filter((route) => route.path.startsWith('/api/internal'));

    const uncoveredRoutes = [
      ...new Set(
        routes
          .filter((route) => !findAdminRouteAccessRule(route.method, route.path))
          .map((route) => `${route.method} ${route.path}`)
      ),
    ].sort();

    expect(routes.length).toBeGreaterThan(0);
    expect(uncoveredRoutes).toEqual([]);
  });

  it('does not rely on a blanket /api/admin/* declaration', async () => {
    const hasBlanketRule = ADMIN_ROUTE_ACCESS_RULES.some((rule) => rule.pattern === '/api/admin/*');
    expect(hasBlanketRule).toBe(false);

    const app = new Hono<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>();
    app.use('*', async (c, next) => {
      c.set('adminAuth', {
        userId: 'admin-1',
        authMethod: 'machine_access_token',
        actorType: 'machine',
        tenantId: 'tenant-a',
        roles: [],
        permissions: [ADMIN_PERMISSIONS.ALL],
        hierarchyLevel: 0,
        mfaVerified: false,
      });
      await next();
    });
    app.use('/api/admin/*', enforceDeclaredAdminRouteAccess());
    app.get('/api/admin/new-control-plane', (c) => c.json({ ok: true }));

    const response = await app.request('/api/admin/new-control-plane');
    expect(response.status).toBe(403);
  });
});
