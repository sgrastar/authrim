/**
 * The step-up of the passkey enrolment link routes, through the real gate: what each operation
 * asks, what the receipt is bound to, and that a machine token is refused even when enforcement is
 * switched off. Only the settings read and the requirement store are replaced.
 */
import { createMemoryAccountLifecycleAuditStore } from '@authrim/ar-lib-core';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminAuthContext, DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  METADATA_JSON,
  TENANT,
  USER,
  completedMarkers,
  linkRow,
  openCore,
  seedAccount,
  seedPasskey,
  type CoreFixture,
} from './helpers/passkey-enrolment-link-fixture';

const state = vi.hoisted(() => ({
  core: null as DatabaseAdapter | null,
  store: null as unknown as ReturnType<
    typeof import('@authrim/ar-lib-core').createMemoryAccountLifecycleAuditStore
  >,
  settings: new Map<string, unknown>(),
  requirement: vi.fn<(env: unknown, binding: Record<string, unknown>) => unknown>(),
}));

vi.mock('../../../ar-lib-core/dist/services/effective-settings', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  resolveEffectiveSettings: async () => Object.fromEntries(state.settings),
}));
vi.mock('../../../ar-lib-core/dist/services/admin-step-up', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createAdminStepUpRequirement: async (env: unknown, binding: Record<string, unknown>) =>
    state.requirement(env, binding),
}));
vi.mock('../admin-account-storage', () => ({
  adminAccountCoreAdapter: async () => state.core,
}));
vi.mock('../account-lifecycle-audit', async () => {
  const { systemLifecycleAuditActor } = await import('@authrim/ar-lib-core');
  return {
    accountLifecycleAuditFromContext: async (_c: unknown, action: string) => ({
      store: state.store,
      action,
      actor: systemLifecycleAuditActor('test'),
    }),
  };
});
vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: async () => 'audit-1' }));
vi.mock('../admin-shared', async (original) => ({
  ...(await original<typeof import('../admin-shared')>()),
  logSanitizedError: vi.fn(),
}));

import { createAdminStepUpOperationHash } from '@authrim/ar-lib-core';
import {
  adminUserPasskeyEnrolmentLinkIssueHandler,
  adminUserPasskeyEnrolmentLinkRevokeHandler,
} from '../admin-user-passkey-enrolment-links';

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

const NOW = Date.now();
const CATALOG = {
  issue: 'user.passkey_enrolment.issue',
  issueAdditional: 'user.passkey_enrolment.issue_additional',
  revoke: 'user.passkey_enrolment.revoke',
} as const;

function human(overrides: Partial<AdminAuthContext> = {}): AdminAuthContext {
  return {
    userId: 'admin-1',
    authMethod: 'session',
    actorType: 'human',
    roles: [],
    tenantId: TENANT,
    sessionTenantId: TENANT,
    sessionId: 'sess-1',
    ...overrides,
  };
}
const freshPasskey = { mfaVerified: true, authenticationTimeMs: NOW - 1000 };

function machine(permissions: string[]): AdminAuthContext {
  return {
    userId: 'machine-1',
    actorId: 'machine-1',
    authMethod: 'machine_access_token',
    actorType: 'machine',
    roles: [],
    tenantScope: ['*'],
    permissions,
    globalPermissions: permissions,
  };
}

describe('passkey enrolment link step-up', () => {
  let core: CoreFixture;
  let auth: AdminAuthContext;
  let app: Hono<{ Bindings: Env }>;

  const call = (method: string, path: string, body?: unknown) =>
    app.request(
      path,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      },
      {
        UI_URL: 'https://login.example.test',
        ISSUER_URL: 'https://auth.example.test',
        LOGIN_UI_EXECUTION_HOST_MODE: 'dedicated',
      }
    );
  const issue = (body: unknown = {}) => call('POST', '/users/user-1/passkey-enrolment-links', body);
  const revoke = () => call('DELETE', '/users/user-1/passkey-enrolment-links/current');

  beforeEach(() => {
    core = openCore();
    seedAccount(core.db);
    state.core = core.adapter;
    state.store = createMemoryAccountLifecycleAuditStore();
    state.settings.clear();
    state.requirement.mockReset().mockImplementation(() => ({
      stepUpId: 'asr_test',
      expiresAt: 123,
    }));
    auth = human();
    app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.set('tenantId' as never, TENANT as never);
      c.set('adminAuth' as never, auth as never);
      await next();
    });
    app.post('/users/:id/passkey-enrolment-links', adminUserPasskeyEnrolmentLinkIssueHandler);
    app.delete(
      '/users/:id/passkey-enrolment-links/current',
      adminUserPasskeyEnrolmentLinkRevokeHandler
    );
  });
  afterEach(() => {
    core.db.close();
    vi.restoreAllMocks();
  });

  it('asks a signed-in admin for a fresh passkey to issue (L1), and writes nothing without one', async () => {
    const response = await issue();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: 'admin_fresh_auth_required',
      required_level: 'L1',
    });
    expect(linkRow(core.db)).toBeUndefined();
    expect(state.store.records.size).toBe(0);
    expect(completedMarkers(core.db)).toBe(0);
  });

  it('issues with a fresh passkey', async () => {
    auth = human(freshPasskey);
    expect((await issue()).status).toBe(201);
    expect(linkRow(core.db)).toMatchObject({ status: 'issued' });
  });

  it('asks L2 for an additional passkey: the receipt is bound to the operation, the reason digest and the version', async () => {
    seedPasskey(core.db);
    auth = human(freshPasskey);
    const response = await issue({ allowAdditional: true, reason: 'Lost phone' });
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({
      error: 'step_up_required',
      required_level: 'L2',
      step_up_id: 'asr_test',
      missing: ['second_factor'],
    });
    expect(linkRow(core.db)).toBeUndefined();
    expect(state.store.records.size).toBe(0);

    const binding = state.requirement.mock.calls[0][1] as {
      operation: string;
      level: string;
      targetTenantId: string;
      operationHash: string;
    };
    expect(binding).toMatchObject({
      operation: CATALOG.issueAdditional,
      level: 'L2',
      targetTenantId: TENANT,
    });
    expect(binding.operationHash).toBe(
      await createAdminStepUpOperationHash({
        operation: CATALOG.issueAdditional,
        alsoCovers: [CATALOG.issue],
        targetTenantId: TENANT,
        targetIds: [USER],
        params: { allowAdditional: true, reason: await sha256Hex('Lost phone') },
        resourceVersion: `0:${await sha256Hex(METADATA_JSON)}`,
      })
    );
    // A different reason is a different operation: a receipt for one does not carry the other.
    await issue({ allowAdditional: true, reason: 'Another reason' });
    expect(
      (state.requirement.mock.calls[1][1] as { operationHash: string }).operationHash
    ).not.toBe(binding.operationHash);
  });

  it('asks a fresh passkey to revoke (L1)', async () => {
    auth = human(freshPasskey);
    await issue();
    auth = human();
    const refused = await revoke();
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      error: 'admin_fresh_auth_required',
      required_level: 'L1',
    });
    expect(linkRow(core.db)!.status).toBe('issued');

    auth = human(freshPasskey);
    expect((await revoke()).status).toBe(200);
    expect(linkRow(core.db)!.status).toBe('revoked');
  });

  describe('a machine token', () => {
    const exemptions = Object.values(CATALOG).map((op) => `admin:step_up_exempt:${op}`);

    it.each([
      ['enforcement on', undefined],
      ['enforcement switched off', false],
    ])('is refused with %s, exemptions or not', async (_label, enforced) => {
      state.settings.set('security.admin_step_up_enforced', enforced);
      auth = machine(['admin:users:write', ...exemptions]);
      for (const body of [{}, { allowAdditional: true, reason: 'because' }]) {
        const response = await issue(body);
        expect(response.status).toBe(403);
        expect(await response.json()).toMatchObject({ error: 'step_up_human_required' });
      }
      expect(linkRow(core.db)).toBeUndefined();
      expect(state.store.records.size).toBe(0);
    });

    it('is refused on revoke with enforcement switched off, exemption or not', async () => {
      auth = human(freshPasskey);
      await issue();
      state.settings.set('security.admin_step_up_enforced', false);
      auth = machine(['admin:users:write', ...exemptions]);
      const response = await revoke();
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({ error: 'step_up_human_required' });
      expect(linkRow(core.db)!.status).toBe('issued');
    });
  });

  it('still asks a human for the step-up when enforcement is switched off', async () => {
    state.settings.set('security.admin_step_up_enforced', false);
    const response = await issue();
    expect(response.status).toBe(403);
    expect(await response.json()).toMatchObject({ error: 'admin_fresh_auth_required' });
  });
});
