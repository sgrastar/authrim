import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({
  stepUp: vi.fn(async (_c: unknown, _descriptor: unknown): Promise<Response | null> => null),
  loadRow: vi.fn(),
  save: vi.fn(),
  roles: vi.fn(),
  auth: vi.fn((): { userId?: string } | undefined => ({ userId: 'admin-1' })),
}));

vi.mock('../admin-step-up-gate', () => ({ requireAdminStepUp: mocks.stepUp }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: () => 'tenant-1',
    getLogger: () => ({
      module: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
    }),
    resolveTenantMetadataContext: async () => ({ coreDb: {} }),
    ensureDatabaseAdapter: (db: unknown) => db,
    loadCredentialIssuanceSettingRow: mocks.loadRow,
    loadTenantRoles: mocks.roles,
    saveCredentialIssuanceSetting: mocks.save,
  };
});

import {
  adminEndUserIssuanceGetHandler,
  adminEndUserIssuancePutHandler,
  adminPreAuthorizedIssuanceGetHandler,
  adminPreAuthorizedIssuancePutHandler,
} from '../credential-issuance-admin';

const END_USER_DOC = {
  enabled: true,
  allowedRoleIds: ['role-a', 'role-gone'],
  minimumKeyStorage: 'iso_18045_moderate',
};

function app() {
  const hono = new Hono<{ Bindings: Env }>();
  hono.use('*', async (c, next) => {
    (c as unknown as { set: (k: string, v: unknown) => void }).set('adminAuth', mocks.auth());
    await next();
  });
  hono.get('/e', adminEndUserIssuanceGetHandler);
  hono.put('/e', adminEndUserIssuancePutHandler);
  hono.get('/p', adminPreAuthorizedIssuanceGetHandler);
  hono.put('/p', adminPreAuthorizedIssuancePutHandler);
  return hono;
}

const put = (path: string, body: unknown) =>
  app().request(path, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });

const BODY = {
  expected_revision: 3,
  enabled: true,
  allowed_role_ids: ['role-a'],
  minimum_key_storage: 'iso_18045_high',
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.mockReturnValue({ userId: 'admin-1' });
  mocks.stepUp.mockResolvedValue(null);
  mocks.roles.mockImplementation(async (_db: unknown, _tenant: string, ids: string[]) => {
    return new Map(ids.filter((id) => id === 'role-a').map((id) => [id, { id, name: 'Staff' }]));
  });
  mocks.loadRow.mockImplementation(async (_db: unknown, _tenant: string, kind: string) => ({
    revision: 3,
    document: kind === 'end_user_haip' ? END_USER_DOC : { enabled: false },
    updatedAt: 50,
    updatedBy: 'admin-0',
  }));
  mocks.save.mockResolvedValue(4);
});

describe('GET end-user', () => {
  it('returns the snake_case view with role names, null for a role that is gone', async () => {
    const response = await app().request('/e');
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      revision: 3,
      enabled: true,
      allowed_roles: [
        { id: 'role-a', name: 'Staff' },
        { id: 'role-gone', name: null },
      ],
      minimum_key_storage: 'iso_18045_moderate',
      updated_at: 50,
      updated_by: 'admin-0',
    });
  });

  it('shows defaults when never saved', async () => {
    mocks.loadRow.mockResolvedValue({
      revision: 0,
      document: null,
      updatedAt: null,
      updatedBy: null,
    });
    expect(await (await app().request('/e')).json()).toEqual({
      revision: 0,
      enabled: false,
      allowed_roles: [],
      minimum_key_storage: 'iso_18045_high',
      updated_at: null,
      updated_by: null,
    });
  });

  it('answers 503 with no-store when the stored setting is unreadable', async () => {
    mocks.loadRow.mockResolvedValue({
      revision: 3,
      document: { enabled: 'yes' },
      updatedAt: 1,
      updatedBy: null,
    });
    const response = await app().request('/e');
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
  });
});

describe('PUT end-user', () => {
  it('saves behind the step-up gate, bound to the revision and the document digest', async () => {
    const response = await put('/e', BODY);
    expect(response.status).toBe(200);
    const descriptor = mocks.stepUp.mock.calls[0][1] as Record<string, unknown>;
    expect(descriptor).toMatchObject({
      operation: 'end_user_issuance.update',
      targetTenantId: 'tenant-1',
      targetIds: ['tenant-1'],
      resourceVersion: 3,
    });
    expect((descriptor.params as { document_sha256: string }).document_sha256).toMatch(
      /^[\w-]{43}$/
    );
    expect(mocks.save.mock.calls[0][1]).toMatchObject({
      tenantId: 'tenant-1',
      kind: 'end_user_haip',
      expectedRevision: 3,
      actorId: 'admin-1',
      document: {
        enabled: true,
        allowedRoleIds: ['role-a'],
        minimumKeyStorage: 'iso_18045_high',
      },
    });
  });

  it('binds a different digest to a different document', async () => {
    await put('/e', BODY);
    await put('/e', { ...BODY, minimum_key_storage: 'iso_18045_moderate' });
    const digests = mocks.stepUp.mock.calls.map(
      (call) => (call[1] as { params: { document_sha256: string } }).params.document_sha256
    );
    expect(digests[0]).not.toBe(digests[1]);
  });

  it('defaults the roles to none and the level to the strongest', async () => {
    expect((await put('/e', { expected_revision: 3, enabled: false })).status).toBe(200);
    expect((mocks.save.mock.calls[0][1] as { document: unknown }).document).toEqual({
      enabled: false,
      allowedRoleIds: [],
      minimumKeyStorage: 'iso_18045_high',
    });
  });

  it('saves nothing when the step-up refuses', async () => {
    mocks.stepUp.mockResolvedValue(
      new Response(JSON.stringify({ error: 'step_up_required' }), { status: 403 })
    );
    expect((await put('/e', BODY)).status).toBe(403);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('refuses a stale revision before spending the step-up, and a conflict at save time', async () => {
    expect((await put('/e', { ...BODY, expected_revision: 2 })).status).toBe(409);
    expect(mocks.stepUp).not.toHaveBeenCalled();
    const { CredentialIssuanceSettingsRevisionConflictError } =
      await import('@authrim/ar-lib-core');
    mocks.save.mockRejectedValue(new CredentialIssuanceSettingsRevisionConflictError());
    expect((await put('/e', BODY)).status).toBe(409);
  });

  it('refuses an unknown role id and a bad level before the step-up', async () => {
    expect((await put('/e', { ...BODY, allowed_role_ids: ['role-a', 'nope'] })).status).toBe(400);
    expect((await put('/e', { ...BODY, minimum_key_storage: 'strong' })).status).toBe(400);
    expect((await put('/e', { ...BODY, allowed_role_ids: ['role-a', 'role-a'] })).status).toBe(400);
    expect((await put('/e', { ...BODY, allowed_role_ids: 'role-a' })).status).toBe(400);
    expect((await put('/e', { ...BODY, enabled: 'yes' })).status).toBe(400);
    expect(mocks.stepUp).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('refuses malformed input and a missing admin identity', async () => {
    for (const body of [
      { enabled: true },
      { ...BODY, expected_revision: -1 },
      { ...BODY, expected_revision: 1.5 },
    ]) {
      expect((await put('/e', body)).status).toBe(400);
    }
    mocks.auth.mockReturnValue(undefined);
    expect((await put('/e', BODY)).status).toBe(401);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('answers 503 and saves nothing when the current setting is unreadable', async () => {
    mocks.loadRow.mockRejectedValue(new Error('db down'));
    const response = await put('/e', BODY);
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(mocks.stepUp).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });
});

describe('saved but unreadable', () => {
  it.each([
    ['/e', BODY],
    ['/p', { expected_revision: 3, enabled: true }],
  ])('answers setting_saved_unreadable with no-store on %s', async (path, body) => {
    let reads = 0;
    mocks.loadRow.mockImplementation(async (_db: unknown, _t: string, kind: string) => {
      reads += 1;
      if (reads > 1) throw new Error('read-back failed');
      return {
        revision: 3,
        document: kind === 'end_user_haip' ? END_USER_DOC : { enabled: false },
        updatedAt: 50,
        updatedBy: 'admin-0',
      };
    });
    const response = await put(path, body);
    expect(response.status).toBe(500);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect((await response.json<{ error: string }>()).error).toBe('setting_saved_unreadable');
    expect(mocks.save).toHaveBeenCalledTimes(1);
  });
});

describe('pre-authorized', () => {
  it('shows and saves the switch behind its own step-up operation', async () => {
    expect(await (await app().request('/p')).json()).toEqual({
      revision: 3,
      enabled: false,
      updated_at: 50,
      updated_by: 'admin-0',
    });
    const response = await put('/p', { expected_revision: 3, enabled: true });
    expect(response.status).toBe(200);
    expect(mocks.stepUp.mock.calls[0][1]).toMatchObject({
      operation: 'pre_authorized_issuance.update',
      resourceVersion: 3,
    });
    expect(mocks.save.mock.calls[0][1]).toMatchObject({
      kind: 'pre_authorized',
      document: { enabled: true },
      expectedRevision: 3,
    });
  });

  it('refuses stale revisions, bad bodies and refused step-ups without saving', async () => {
    expect((await put('/p', { expected_revision: 1, enabled: true })).status).toBe(409);
    expect((await put('/p', { expected_revision: 3 })).status).toBe(400);
    mocks.stepUp.mockResolvedValue(new Response('{}', { status: 403 }));
    expect((await put('/p', { expected_revision: 3, enabled: true })).status).toBe(403);
    mocks.auth.mockReturnValue(undefined);
    expect((await put('/p', { expected_revision: 3, enabled: true })).status).toBe(401);
    expect(mocks.save).not.toHaveBeenCalled();
  });
});
