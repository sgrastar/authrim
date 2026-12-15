import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  adapter: { queryOne: vi.fn(), execute: vi.fn(), query: vi.fn(), batch: vi.fn() },
  audit: vi.fn(),
  operationalLog: vi.fn(),
  retention: vi.fn(),
  scheduleAudit: vi.fn(),
  logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
  transition: vi.fn<(env: unknown, input: unknown) => Promise<unknown>>(async () => ({
    lifecycle: 'active',
  })),
  // The audited transition itself (AccountLifecycleService) is covered over real SQL in
  // account-status-audited.test.ts and admin-account-status-sessions-routed-real-sql.test.ts.
  audited: vi.fn<(...args: unknown[]) => Promise<'taken' | 'superseded'>>(async () => 'taken'),
}));

vi.mock('../account-status-audited', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-status-audited')>()),
  transitionAccountLifecycleAudited: mocks.audited,
}));

vi.mock('../account-lifecycle-audit', async () =>
  (await import('./helpers/test-lifecycle-audit')).lifecycleAuditModuleMock()
);
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: vi.fn(() => 'tenant-a'),
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: mocks.adapter })),
    createPIIContextFromHono: vi.fn(() => ({ defaultPiiAdapter: mocks.adapter })),
    createAuditLogFromContext: mocks.audit,
    storeOperationalLog: mocks.operationalLog,
    getOperationalLogRetentionDays: mocks.retention,
    getLogger: vi.fn(() => ({ module: vi.fn(() => mocks.logger) })),
    transitionAccountAuthenticationState: mocks.transition,
    // Suspending and locking also read the sessions they ended: the same transition.
    transitionAccountAuthenticationStateEndingSessions: vi.fn(
      async (env: unknown, input: unknown) => ({
        state: await mocks.transition(env, input),
        endedSessionIds: [],
      })
    ),
    readAccountAuthenticationState: vi.fn(async () => ({
      lifecycle: 'active',
      lifecycleOperationId: null,
      lifecycleVersionMs: null,
    })),
    createErrorResponse: vi.fn((c, code, options) => {
      const status =
        code === actual.AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND
          ? 404
          : code === actual.AR_ERROR_CODES.INTERNAL_ERROR
            ? 500
            : 400;
      return c.json({ error: code, ...options }, status);
    }),
  };
});

vi.mock('../admin-shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../admin-shared')>();
  return {
    ...actual,
    scheduleAdminAuditLog: mocks.scheduleAudit,
    logSanitizedError: vi.fn(),
  };
});

import { readAccountAuthenticationState } from '@authrim/ar-lib-core';
import { adminUserActivateHandler, adminUserLockHandler, adminUserSuspendHandler } from '../admin';

// Admin operations are recorded through the forwarding shim (see the helper).
vi.mock('../admin-operation-audit', () => import('./helpers/legacy-admin-audit-shim'));

function context(
  options: {
    id?: string;
    body?: unknown;
    bodyError?: boolean;
    env?: Record<string, unknown>;
    adminId?: string;
  } = {}
) {
  return {
    get: vi.fn((name: string) =>
      name === 'adminAuth' && options.adminId ? { userId: options.adminId } : undefined
    ),
    req: {
      param: vi.fn(() => options.id ?? 'user-1'),
      json: options.bodyError
        ? vi.fn().mockRejectedValue(new SyntaxError('bad json'))
        : vi.fn().mockResolvedValue(options.body ?? {}),
      header: vi.fn((name: string) => (name === 'X-Request-ID' ? 'request-1' : undefined)),
    },
    env: options.env ?? {},
    json: vi.fn((value: unknown, status = 200) => Response.json(value, { status })),
  } as never;
}

function queueAccount(status: string | undefined, primarySubjectId: string | null = 'subject-1') {
  mocks.adapter.queryOne
    .mockResolvedValueOnce({
      id: 'account-1',
      lifecycle_state: status === 'active' || status === undefined ? 'active' : status,
      metadata_json: status === undefined ? '{}' : JSON.stringify({ status }),
    })
    .mockResolvedValueOnce({ id: 'account-1', primary_subject_id: primarySubjectId });
}

describe('admin user account status transitions', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.adapter.queryOne.mockReset();
    mocks.adapter.execute.mockReset();
    mocks.adapter.query.mockReset();
    mocks.adapter.queryOne.mockResolvedValue(null);
    mocks.adapter.execute.mockResolvedValue({ success: true, rowsAffected: 1 });
    mocks.adapter.batch.mockReset();
    mocks.adapter.batch.mockImplementation(async (statements: unknown[]) =>
      statements.map(() => ({ success: true, rowsAffected: 1 }))
    );
    mocks.adapter.query.mockResolvedValue([]);
    mocks.audit.mockResolvedValue(undefined);
    mocks.audited.mockReset().mockResolvedValue('taken');
    mocks.operationalLog.mockResolvedValue(undefined);
    mocks.retention.mockResolvedValue(90);
  });

  it.each([[adminUserSuspendHandler], [adminUserLockHandler], [adminUserActivateHandler]])(
    'requires a user route ID %#',
    async (handler) => {
      expect((await handler(context({ id: '' }))).status).toBe(400);
    }
  );

  it.each([
    [adminUserSuspendHandler, {}],
    [adminUserSuspendHandler, { reason_code: 'invalid' }],
    [adminUserLockHandler, {}],
    [adminUserLockHandler, { reason_code: 'invalid' }],
    [adminUserActivateHandler, {}],
    [adminUserActivateHandler, { reason_code: 'invalid' }],
  ])('rejects unsupported reason code %#', async (handler, body) => {
    expect((await handler(context({ body }))).status).toBe(400);
  });

  it.each([0, 8761])('rejects suspension duration %s', async (duration_hours) => {
    expect(
      (
        await adminUserSuspendHandler(
          context({ body: { reason_code: 'admin_action', duration_hours } })
        )
      ).status
    ).toBe(400);
  });

  it.each(['not-a-date', '2026-13-01'])('rejects invalid unlock time %s', async (unlock_at) => {
    expect(
      (await adminUserLockHandler(context({ body: { reason_code: 'admin_action', unlock_at } })))
        .status
    ).toBe(400);
  });

  it.each([
    [adminUserSuspendHandler, { reason_code: 'admin_action' }],
    [adminUserLockHandler, { reason_code: 'admin_action' }],
    [adminUserActivateHandler, { reason_code: 'admin_action' }],
  ])('does not mutate a user outside the tenant %#', async (handler, body) => {
    expect((await handler(context({ body }))).status).toBe(404);
    expect(mocks.adapter.execute).not.toHaveBeenCalled();
  });

  it.each([false, true])('suspends a user with explicit revocation=%s', async (revoke) => {
    queueAccount(undefined, revoke ? 'subject-1' : null);
    const response = await adminUserSuspendHandler(
      context({
        body: {
          reason_code: 'admin_action',
          duration_hours: 24,
          revoke_tokens: revoke,
          revoke_sessions: revoke,
        },
      })
    );
    const body = (await response.json()) as {
      status: string;
      expires_at: string;
      revoked: unknown;
    };
    expect(body).toMatchObject({
      status: 'suspended',
      previous_status: 'active',
      expires_at: expect.any(String),
      revoked: { tokens: revoke ? -1 : 0, sessions: revoke ? -1 : 0 },
    });
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.anything(),
      'user.suspend',
      'user',
      'user-1',
      expect.not.objectContaining({ reason_detail: expect.anything() })
    );
  });

  it('suspends indefinitely by default and implicitly revokes access', async () => {
    queueAccount('active');
    const body = (await (
      await adminUserSuspendHandler(context({ body: { reason_code: 'security_incident' } }))
    ).json()) as Record<string, unknown>;
    expect(body).not.toHaveProperty('expires_at');
    expect(body.revoked).toEqual({ tokens: -1, sessions: -1 });
  });

  it.each([undefined, '2027-01-01T00:00:00.000Z'])(
    'locks with unlock time %#',
    async (unlock_at) => {
      queueAccount('suspended');
      const response = await adminUserLockHandler(
        context({ body: { reason_code: 'security_incident', unlock_at } })
      );
      const body = (await response.json()) as Record<string, unknown>;
      expect(body).toMatchObject({ status: 'locked', previous_status: 'suspended' });
      expect(body.hasOwnProperty('unlock_at')).toBe(Boolean(unlock_at));
    }
  );

  it.each(['deleted'])('does not activate user already in terminal state %s', async (status) => {
    mocks.adapter.queryOne.mockResolvedValueOnce({
      id: 'account-1',
      lifecycle_state: status,
      metadata_json: JSON.stringify({ status }),
    });
    expect(
      (await adminUserActivateHandler(context({ body: { reason_code: 'investigation_cleared' } })))
        .status
    ).toBe(400);
    expect(mocks.adapter.execute).not.toHaveBeenCalled();
    expect(mocks.adapter.batch).not.toHaveBeenCalled();
  });

  it('activates a locked user and clears all restriction metadata', async () => {
    queueAccount('locked');
    const response = await adminUserActivateHandler(
      context({ body: { reason_code: 'false_positive' } })
    );
    await expect(response.json()).resolves.toMatchObject({
      status: 'active',
      previous_status: 'locked',
    });
    // One audited transition: active, with every restriction cleared.
    expect(mocks.audited).toHaveBeenCalledWith(
      expect.anything(),
      'user.activated',
      expect.anything(),
      expect.objectContaining({
        lifecycle: 'active',
        status: 'active',
        metadataPatch: {
          suspended_at: null,
          suspended_until: null,
          locked_at: null,
          locked_until: null,
        },
      })
    );
    expect(mocks.audit).toHaveBeenCalledWith(
      expect.anything(),
      'user.activate',
      'user',
      'user-1',
      expect.anything()
    );
  });

  it.each([
    ['activate', adminUserActivateHandler, 'locked'],
    ['suspend', adminUserSuspendHandler, 'active'],
  ] as const)(
    'answers 409 and records nothing when a newer transition got there first (%s)',
    async (_name, handler, current) => {
      queueAccount(current);
      mocks.audited.mockResolvedValueOnce('superseded');
      const response = await handler(context({ body: { reason_code: 'admin_action' } }));
      expect(response.status).toBe(409);
      expect(mocks.audit).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['deleted account whose status still says active', 'deleted', 'active'],
    ['account being deleted', 'deleting', 'deleting'],
  ])('never activates a %s', async (_name, lifecycleState, authentication) => {
    mocks.adapter.queryOne.mockResolvedValueOnce({
      id: 'account-1',
      lifecycle_state: lifecycleState,
      metadata_json: JSON.stringify({ status: 'active' }),
    });
    vi.mocked(readAccountAuthenticationState).mockResolvedValueOnce({
      lifecycle: authentication as never,
      lifecycleOperationId: null,
      lifecycleVersionMs: null,
      revokedAfterMs: null,
      lastLoginAtMs: null,
    });
    const response = await adminUserActivateHandler(
      context({ body: { reason_code: 'admin_action' } })
    );
    expect(response.status).toBe(400);
    expect(mocks.audited).not.toHaveBeenCalled();
  });

  it('activates again an account already active (converges: the service settles it)', async () => {
    queueAccount('active');
    const response = await adminUserActivateHandler(
      context({ body: { reason_code: 'admin_action' } })
    );
    expect(response.status).toBe(200);
    expect(mocks.audited).toHaveBeenCalledWith(
      expect.anything(),
      'user.activated',
      expect.anything(),
      expect.objectContaining({ lifecycle: 'active' })
    );
  });

  it.each([
    [
      adminUserSuspendHandler,
      'user.suspend',
      { reason_code: 'admin_action', reason_detail: 'private' },
    ],
    [adminUserLockHandler, 'user.lock', { reason_code: 'investigation', reason_detail: 'private' }],
    [
      adminUserActivateHandler,
      'user.activate',
      { reason_code: 'admin_action', reason_detail: 'private' },
    ],
  ])(
    'stores private reason detail only in encrypted operational logs %#',
    async (handler, action, body) => {
      queueAccount(action === 'user.activate' ? 'locked' : 'active');
      const response = await handler(
        context({
          body,
          adminId: 'admin-1',
          env: { PII_ENCRYPTION_KEY: 'secret', AUTHRIM_CONFIG: {} },
        })
      );
      expect(response.status).toBe(200);
      expect(mocks.operationalLog).toHaveBeenCalledWith(
        expect.objectContaining({ PII_ENCRYPTION_KEY: 'secret' }),
        expect.objectContaining({ action, reasonDetail: 'private', actorId: 'admin-1' })
      );
      expect(JSON.stringify(mocks.audit.mock.calls)).not.toContain('private');
    }
  );

  it('does not fail the status transition when encrypted operational logging fails', async () => {
    queueAccount('active');
    mocks.operationalLog.mockRejectedValueOnce(new Error('R2 unavailable'));
    expect(
      (
        await adminUserSuspendHandler(
          context({
            body: { reason_code: 'admin_action', reason_detail: 'private' },
            env: { PII_ENCRYPTION_KEY: 'secret' },
          })
        )
      ).status
    ).toBe(200);
    expect(mocks.logger.warn).toHaveBeenCalled();
  });

  it.each([
    [adminUserSuspendHandler, { reason_code: 'admin_action' }],
    [adminUserLockHandler, { reason_code: 'admin_action' }],
    [adminUserActivateHandler, { reason_code: 'admin_action' }],
  ])('returns internal_error for status persistence failure %#', async (handler, body) => {
    queueAccount(handler === adminUserActivateHandler ? 'locked' : 'active');
    mocks.audited.mockRejectedValueOnce(new Error('D1 unavailable'));
    expect((await handler(context({ body }))).status).toBe(500);
  });

  it('answers 503 when the change cannot be audited (nothing changed)', async () => {
    queueAccount('active');
    mocks.audited.mockRejectedValueOnce(new Error('account_lifecycle_audit_unavailable'));
    const response = await adminUserSuspendHandler(
      context({ body: { reason_code: 'admin_action' } })
    );
    expect(response.status).toBe(503);
    expect(mocks.audit).not.toHaveBeenCalled();
  });
});
