import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { AdminAuthContext } from '../../types/admin';
import type { Env } from '../../types/env';

const mocks = vi.hoisted(() => ({
  resolveEffectiveSettings: vi.fn(),
  consumeAdminStepUpReceipt: vi.fn(),
  createAdminStepUpRequirement: vi.fn(),
  findActive: vi.fn(),
  requireAdapter: vi.fn(() => ({})),
  findApprovers: vi.fn(),
  challenges: new Map<string, Record<string, unknown>>(),
}));

vi.mock('../effective-settings', () => ({
  resolveEffectiveSettings: mocks.resolveEffectiveSettings,
}));
vi.mock('../admin-database-adapter', () => ({
  requireDedicatedAdminDatabaseAdapter: mocks.requireAdapter,
}));
vi.mock('../../repositories/admin/admin-second-factor', () => ({
  AdminSecondFactorRepository: class {
    findActive = mocks.findActive;
  },
}));
vi.mock('../admin-step-up', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../admin-step-up')>();
  return {
    ...actual,
    consumeAdminStepUpReceipt: mocks.consumeAdminStepUpReceipt,
    createAdminStepUpRequirement: mocks.createAdminStepUpRequirement,
  };
});

vi.mock('../admin-step-up-approval', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../admin-step-up-approval')>()),
  findEligibleAdminStepUpApprovers: mocks.findApprovers,
}));
// One in-memory ChallengeStore, for the tests that use real requirements and receipts.
vi.mock('../../utils/challenge-sharding', () => ({
  getChallengeStoreByChallengeId: async () => ({
    storeChallengeRpc: async (request: Record<string, unknown>) => {
      mocks.challenges.set(String(request.id), { ...request, expiresAt: Infinity });
    },
    getChallengeRpc: async (id: string) => mocks.challenges.get(id) ?? null,
    consumeChallengeRpc: async ({ id, type }: { id: string; type: string }) => {
      const stored = mocks.challenges.get(id);
      if (stored?.type !== type) throw new Error('missing');
      mocks.challenges.delete(id);
      return stored;
    },
  }),
}));

import {
  AdminStepUpError,
  createAdminStepUpOperationHash,
  issueAdminStepUpReceipt,
  peekAdminStepUpRequirement,
} from '../admin-step-up';
import {
  effectiveAdminStepUpLevel,
  readAdminStepUpPolicy,
  requireAdminStepUp,
  resolveAdminStepUpLevelForActor,
  type AdminStepUpGateHooks,
} from '../admin-step-up-gate';

const NOW = 50_000_000;

function human(overrides: Partial<AdminAuthContext> = {}): AdminAuthContext {
  return {
    userId: 'admin-1',
    authMethod: 'session',
    actorType: 'human',
    roles: [],
    tenantId: 'tenant-a',
    sessionTenantId: 'default',
    sessionId: 'sess-1',
    mfaVerified: true,
    authenticationTimeMs: NOW - 1000,
    ...overrides,
  };
}

const revokeAll = {
  operation: 'sessions.revoke_all' as const,
  targetTenantId: 'tenant-a',
  targetIds: ['user-1'],
};
const deleteTenant = { operation: 'tenant.delete' as const, targetTenantId: 'tenant-a' };

async function run(
  descriptor: Parameters<typeof requireAdminStepUp>[1],
  auth: AdminAuthContext | null = human(),
  headers: Record<string, string> = {},
  hooks?: AdminStepUpGateHooks
) {
  const app = new Hono<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>();
  app.post('/op', async (c) => {
    if (auth) c.set('adminAuth', auth);
    const refused = await requireAdminStepUp(c, descriptor, NOW, hooks);
    return refused ?? c.json({ ran: true });
  });
  const response = await app.request('/op', { method: 'POST', headers }, {});
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

describe('requireAdminStepUp', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveEffectiveSettings.mockResolvedValue({});
    mocks.findActive.mockResolvedValue({ id: 'sf-1', kind: 'webauthn_credential' });
    mocks.createAdminStepUpRequirement.mockResolvedValue({
      stepUpId: 'asr_requirement',
      expiresAt: NOW + 300_000,
    });
  });

  it('marks a refusal retryable, so a repeat with the same Idempotency-Key reaches the handler', async () => {
    mocks.resolveEffectiveSettings.mockResolvedValue({});
    const app = new Hono<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>();
    let marked: unknown;
    app.post('/op', async (c) => {
      c.set('adminAuth', human());
      // L2 without a receipt: refused with step_up_required.
      const refused = await requireAdminStepUp(c, deleteTenant, NOW);
      marked = (c as unknown as { get: (key: string) => unknown }).get(
        'idempotencyResponseRetryable'
      );
      return refused ?? c.json({ ran: true });
    });
    const response = await app.request('/op', { method: 'POST' }, {});
    expect(response.status).toBe(403);
    expect(marked).toBe(true);
  });

  it('requires an L2 receipt for federation activation and L1 freshness for containment', async () => {
    const activation = await run({
      operation: 'federation.trust.activate',
      targetTenantId: 'tenant-a',
    });
    expect(activation.status).toBe(403);
    expect(activation.body).toMatchObject({ error: 'step_up_required', required_level: 'L2' });
    const descriptor: Parameters<typeof requireAdminStepUp>[1] = {
      operation: 'federation.trust.disable',
      targetTenantId: 'tenant-a',
    };
    expect((await run(descriptor)).status).toBe(200);
    const stale = await run(descriptor, human({ authenticationTimeMs: NOW - 600_000 }));
    expect(stale.status).toBe(403);
    expect(stale.body).toMatchObject({ error: 'admin_fresh_auth_required', required_level: 'L1' });
  });

  it('keeps containment at L2 under a legacy federation override', async () => {
    mocks.resolveEffectiveSettings.mockResolvedValue({
      'security.admin_step_up_overrides': { 'federation.trust.update': 'L2' },
    });
    const result = await run({ operation: 'federation.trust.disable', targetTenantId: 'tenant-a' });
    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ error: 'step_up_required', required_level: 'L2' });
  });

  it('lets an L1 operation through with a fresh passkey', async () => {
    await expect(run(revokeAll)).resolves.toEqual({ status: 200, body: { ran: true } });
    // Read fresh: the policy decides what satisfies L2, so it is never taken from the cache.
    expect(mocks.resolveEffectiveSettings).toHaveBeenCalledWith({}, 'security', {
      tenantId: 'tenant-a',
      fresh: true,
    });
  });

  it('asks for passkey re-authentication on L1 with an old passkey', async () => {
    const { status, body } = await run(revokeAll, human({ authenticationTimeMs: NOW - 600_000 }));

    expect(status).toBe(403);
    expect(body).toMatchObject({
      error: 'admin_fresh_auth_required',
      fresh_auth_required: true,
      required_level: 'L1',
    });
    expect(mocks.createAdminStepUpRequirement).not.toHaveBeenCalled();
  });

  it('applies a tenant raise from L1 to L2', async () => {
    mocks.resolveEffectiveSettings.mockResolvedValue({
      'security.admin_step_up_overrides': { 'sessions.revoke_all': 'L2' },
    });

    const { status, body } = await run(revokeAll);

    expect(status).toBe(403);
    expect(body).toMatchObject({ error: 'step_up_required', required_level: 'L2' });
  });

  it('ignores an override that would lower the catalog', async () => {
    mocks.resolveEffectiveSettings.mockResolvedValue({
      'security.admin_step_up_overrides': { 'tenant.delete': 'L1' },
    });

    expect((await run(deleteTenant)).body).toMatchObject({ required_level: 'L2' });
  });

  it('leaves a requirement bound to the session and the operation for L2', async () => {
    const { status, body } = await run(deleteTenant);

    expect(status).toBe(403);
    expect(body).toEqual({
      error: 'step_up_required',
      error_description: 'This operation needs a step-up receipt',
      required_level: 'L2',
      step_up_id: 'asr_requirement',
      expires_at: NOW + 300_000,
      missing: ['second_factor'],
    });
    const [, binding] = mocks.createAdminStepUpRequirement.mock.calls[0] as [unknown, unknown];
    expect(binding).toEqual({
      adminUserId: 'admin-1',
      sessionId: 'sess-1',
      homeTenantId: 'default',
      targetTenantId: 'tenant-a',
      level: 'L2',
      operation: 'tenant.delete',
      operationHash: await createAdminStepUpOperationHash(deleteTenant),
    });
  });

  it('runs an L2 operation once its receipt is accepted', async () => {
    mocks.consumeAdminStepUpReceipt.mockResolvedValue(undefined);

    const result = await run(deleteTenant, human({ secondFactorId: 'sf-1' }), {
      'authrim-step-up-receipt': 'asp_receipt',
    });

    expect(result).toEqual({ status: 200, body: { ran: true } });
    const [, receipt] = mocks.consumeAdminStepUpReceipt.mock.calls[0] as [unknown, string];
    expect(receipt).toBe('asp_receipt');
    expect(mocks.createAdminStepUpRequirement).not.toHaveBeenCalled();
  });

  it('asks for a new receipt when the one presented is refused', async () => {
    mocks.consumeAdminStepUpReceipt.mockRejectedValue(
      new AdminStepUpError('step_up_required', 'used')
    );

    const { status, body } = await run(deleteTenant, human({ secondFactorId: 'sf-1' }), {
      'authrim-step-up-receipt': 'asp_receipt',
    });

    expect(status).toBe(403);
    expect(body).toMatchObject({ error: 'step_up_required', step_up_id: 'asr_requirement' });
  });

  it('does not spend a receipt once the second factor behind it was revoked', async () => {
    mocks.findActive.mockResolvedValue(null);

    const { status, body } = await run(deleteTenant, human({ secondFactorId: 'sf-1' }), {
      'authrim-step-up-receipt': 'asp_receipt',
    });

    expect(status).toBe(403);
    expect(body).toMatchObject({ error: 'step_up_required' });
    expect(mocks.findActive).toHaveBeenCalledWith('admin-1', 'sf-1');
    expect(mocks.consumeAdminStepUpReceipt).not.toHaveBeenCalled();
  });

  it('does not spend a receipt resting on a TOTP factor the tenant does not allow', async () => {
    mocks.findActive.mockResolvedValue({ id: 'sf-1', kind: 'totp' });
    // The tenant never listed totp (hardware only is the default).
    mocks.resolveEffectiveSettings.mockResolvedValue({});

    const { status, body } = await run(deleteTenant, human({ secondFactorId: 'sf-1' }), {
      'authrim-step-up-receipt': 'asp_receipt',
    });

    expect(status).toBe(403);
    expect(body).toMatchObject({ error: 'step_up_required' });
    expect(mocks.consumeAdminStepUpReceipt).not.toHaveBeenCalled();
  });

  it('does not let an unreadable allowed list widen what the gate accepts', async () => {
    mocks.findActive.mockResolvedValue({ id: 'sf-1', kind: 'totp' });
    mocks.resolveEffectiveSettings.mockResolvedValue({
      'security.admin_second_factor_allowed_kinds': ['totp'],
    });

    const { status } = await run(deleteTenant, human({ secondFactorId: 'sf-1' }), {
      'authrim-step-up-receipt': 'asp_receipt',
    });

    expect(status).toBe(403);
    expect(mocks.consumeAdminStepUpReceipt).not.toHaveBeenCalled();
  });

  it('spends a receipt resting on a TOTP factor once the tenant allows totp', async () => {
    mocks.findActive.mockResolvedValue({ id: 'sf-1', kind: 'totp' });
    mocks.resolveEffectiveSettings.mockResolvedValue({
      'security.admin_second_factor_allowed_kinds': ['hardware', 'totp'],
    });
    mocks.consumeAdminStepUpReceipt.mockResolvedValue(undefined);

    const { status } = await run(deleteTenant, human({ secondFactorId: 'sf-1' }), {
      'authrim-step-up-receipt': 'asp_receipt',
    });

    expect(status).toBe(200);
    expect(mocks.consumeAdminStepUpReceipt).toHaveBeenCalled();
  });

  it('does not take a receipt from a session without a verified second factor', async () => {
    const { status } = await run(deleteTenant, human(), { 'authrim-step-up-receipt': 'asp_x' });

    expect(status).toBe(403);
    expect(mocks.consumeAdminStepUpReceipt).not.toHaveBeenCalled();
  });

  describe('platform enforcement switch', () => {
    it('lets operations through while the platform turned enforcement off', async () => {
      mocks.resolveEffectiveSettings.mockResolvedValue({
        'security.admin_step_up_enforced': false,
      });

      await expect(run(deleteTenant)).resolves.toEqual({ status: 200, body: { ran: true } });
      await expect(
        run(deleteTenant, human({ authMethod: 'machine_access_token', actorType: 'machine' }))
      ).resolves.toMatchObject({ status: 200 });
    });

    it.each([
      'admin_step_up.policy.relax',
      'admin.second_factor.add',
      'admin.second_factor.remove',
    ] as const)('keeps %s protected while enforcement is off', async (operation) => {
      mocks.resolveEffectiveSettings.mockResolvedValue({
        'security.admin_step_up_enforced': false,
      });

      const { status, body } = await run({ operation, targetTenantId: 'tenant-a' });

      expect(status).toBe(403);
      expect(body).toMatchObject({ error: 'step_up_required' });
    });

    it.each([undefined, 'false', 0, null])(
      'enforces for anything but false (%s)',
      async (value) => {
        mocks.resolveEffectiveSettings.mockResolvedValue({
          'security.admin_step_up_enforced': value,
        });

        expect((await run(deleteTenant)).status).toBe(403);
      }
    );
  });

  describe('machine principals', () => {
    const machine = (permissions: string[], globalPermissions: string[] = []) =>
      human({
        authMethod: 'machine_access_token',
        actorType: 'machine',
        sessionId: undefined,
        permissions,
        globalPermissions,
      });

    it('lets a machine through with the operation’s own exemption', async () => {
      await expect(
        run(deleteTenant, machine(['admin:step_up_exempt:tenant.delete']))
      ).resolves.toEqual({ status: 200, body: { ran: true } });
      await expect(
        run(deleteTenant, machine([], ['admin:step_up_exempt:tenant.delete']))
      ).resolves.toMatchObject({ status: 200 });
    });

    it.each([
      ['another operation’s exemption', ['admin:step_up_exempt:signing_key.rotate']],
      ['a wildcard', ['*']],
      ['admin:*', ['admin:*']],
      ['a namespace wildcard', ['admin:step_up_exempt:*']],
    ])('refuses a machine holding only %s', async (_label, permissions) => {
      const { status, body } = await run(deleteTenant, machine(permissions));

      expect(status).toBe(403);
      expect(body).toMatchObject({ error: 'step_up_human_required' });
    });

    it('a request that also performs another operation needs the exemption for each', async () => {
      const compound = {
        operation: 'webhook.destination.update' as const,
        targetTenantId: 'tenant-a',
        alsoCovers: ['audit.retention.shorten' as const],
      };
      const onlyOne = await run(
        compound,
        machine(['admin:step_up_exempt:webhook.destination.update'])
      );
      expect(onlyOne.status).toBe(403);
      expect(onlyOne.body).toMatchObject({ error: 'step_up_human_required' });
      await expect(
        run(
          compound,
          machine([
            'admin:step_up_exempt:webhook.destination.update',
            'admin:step_up_exempt:audit.retention.shorten',
          ])
        )
      ).resolves.toMatchObject({ status: 200 });
    });

    it('does not exempt an agent, nor anyone from an always-enforced operation', async () => {
      const agent = human({
        authMethod: 'bearer',
        actorType: 'agent',
        permissions: ['admin:step_up_exempt:tenant.delete'],
      });
      expect((await run(deleteTenant, agent)).status).toBe(403);
      const relax = {
        operation: 'admin_step_up.policy.relax' as const,
        targetTenantId: 'tenant-a',
      };
      expect(
        (await run(relax, machine(['admin:step_up_exempt:admin_step_up.policy.relax']))).status
      ).toBe(403);
    });

    it('never lets a machine turn the code handoff on, exemption or not, enforcement on or off', async () => {
      const enable = {
        operation: 'admin_invitation.code_handoff.enable' as const,
        targetTenantId: 'tenant-a',
      };
      const exempt = machine([
        'admin:step_up_exempt:admin_invitation.code_handoff.enable',
        'admin:admin_invitations:code_handoff',
        '*',
      ]);
      for (const enforced of [undefined, true, false]) {
        mocks.resolveEffectiveSettings.mockResolvedValue({
          'security.admin_step_up_enforced': enforced,
        });
        const { status, body } = await run(enable, exempt);
        expect(status).toBe(403);
        expect(body).toMatchObject({ error: 'step_up_human_required' });
      }
    });

    it('does not let a human session skip the step-up with an exemption', async () => {
      const { status } = await run(
        deleteTenant,
        human({ permissions: ['admin:step_up_exempt:tenant.delete'] })
      );

      expect(status).toBe(403);
    });
  });

  it.each([
    ['no admin', null],
    ['a machine token', human({ authMethod: 'machine_access_token', actorType: 'machine' })],
    ['an agent session', human({ actorType: 'agent' })],
    ['a session without its tenant', human({ sessionTenantId: undefined })],
  ])('refuses %s', async (_label, auth) => {
    const { status, body } = await run(deleteTenant, auth);

    expect(status).toBe(403);
    expect(body).toMatchObject({ error: 'step_up_human_required', required_level: 'L2' });
    expect(mocks.createAdminStepUpRequirement).not.toHaveBeenCalled();
  });

  it('refuses when the tenant policy cannot be read', async () => {
    mocks.resolveEffectiveSettings.mockRejectedValue(new Error('KV down'));

    const { status, body } = await run(revokeAll);

    expect(status).toBe(503);
    expect(body).toMatchObject({ error: 'step_up_unavailable' });
  });
});

describe('readAdminStepUpPolicy / effectiveAdminStepUpLevel', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("reads the tenant's overrides and the platform switch", async () => {
    mocks.resolveEffectiveSettings.mockResolvedValue({
      'security.admin_step_up_overrides': { 'client.secret.rotate': 'L2' },
      'security.admin_step_up_enforced': false,
      'security.admin_second_factor_allowed_kinds': ['hardware', 'totp'],
      'security.admin_step_up_l3_include_top_rank': true,
      'security.admin_step_up_l3_approver_rank': 'anything stored',
      'security.other': 1,
    });

    await expect(readAdminStepUpPolicy({} as Env, 'tenant-a')).resolves.toEqual({
      overrides: { 'client.secret.rotate': 'L2' },
      enforced: false,
      allowedKinds: ['hardware', 'totp'],
      l3: {
        'security.admin_step_up_l3_include_top_rank': true,
        'security.admin_step_up_l3_approver_rank': 'anything stored',
      },
    });
    expect(mocks.resolveEffectiveSettings).toHaveBeenCalledWith({}, 'security', {
      tenantId: 'tenant-a',
      fresh: true,
    });
  });

  it('throws when the settings cannot be read', async () => {
    mocks.resolveEffectiveSettings.mockRejectedValue(new Error('KV down'));

    await expect(readAdminStepUpPolicy({} as Env, 'tenant-a')).rejects.toThrow('KV down');
  });

  it('gives the catalog level, raised by the tenant, while enforcement is on', () => {
    const policy = {
      overrides: { 'client.secret.rotate': 'L2' },
      enforced: undefined,
      allowedKinds: undefined,
      l3: {},
    };

    expect(effectiveAdminStepUpLevel('client.secret.rotate', policy)).toBe('L2');
    expect(effectiveAdminStepUpLevel('sessions.revoke_all', policy)).toBe('L1');
  });

  it('treats activation and the compatibility trust-update operation identically when enforcement is off', () => {
    const policy = { overrides: undefined, enforced: false, allowedKinds: undefined, l3: {} };
    expect(effectiveAdminStepUpLevel('federation.trust.activate', policy)).toBe(
      effectiveAdminStepUpLevel('federation.trust.update', policy)
    );
  });

  it('gives L0 only when enforcement is off in so many words, never for always-enforced ones', () => {
    expect(
      effectiveAdminStepUpLevel('tenant.delete', {
        overrides: undefined,
        enforced: false,
        allowedKinds: undefined,
        l3: {},
      })
    ).toBe('L0');
    expect(
      effectiveAdminStepUpLevel('tenant.delete', {
        overrides: undefined,
        enforced: 'false',
        allowedKinds: undefined,
        l3: {},
      })
    ).toBe('L2');
    expect(
      effectiveAdminStepUpLevel('admin.second_factor.remove', {
        overrides: undefined,
        enforced: false,
        allowedKinds: undefined,
        l3: {},
      })
    ).toBe('L2');
  });
});

describe('L3: another admin must approve', () => {
  const RAISED = { 'tenant.delete': 'L3' };
  const settings = (extra: Record<string, unknown> = {}, overrides: unknown = RAISED) =>
    mocks.resolveEffectiveSettings.mockResolvedValue({
      'security.admin_step_up_overrides': overrides,
      ...extra,
    });
  const approvers = (changes: Record<string, unknown> = {}) =>
    mocks.findApprovers.mockResolvedValue({
      approvers: [{ adminUserId: 'boss', form: 'escalation' }],
      awaitingFactor: [],
      tenantTop: 80,
      operatorRank: 40,
      operatorIsTop: false,
      operatorRoles: ['ar_support'],
      truncated: false,
      ...changes,
    });
  const operator = (overrides: Partial<AdminAuthContext> = {}) =>
    human({
      roles: ['ar_support'],
      secondFactorId: 'sf-1',
      secondFactorVerifiedAtMs: NOW - 1000,
      ...overrides,
    });
  const summary = { tenant_name: 'Shop' };
  const deletion = { ...deleteTenant, approvalSummary: summary };
  const approval = {
    requestId: 'req-1',
    approverId: 'boss',
    form: 'escalation' as const,
    method: 'admin_step_up_l2',
  };
  const allHooks = () => ({
    onApprovalFallback: vi.fn().mockResolvedValue(true),
    onApprovalUsed: vi.fn().mockResolvedValue(undefined),
    findApproval: vi.fn().mockResolvedValue({
      status: 'pending',
      request_id: 'apr_1',
      expires_at: NOW + 1,
      form: null,
    }),
  });
  const presented = (receipt: string) => ({ 'authrim-step-up-receipt': receipt });
  /** The receipt for the requirement a refusal left, as the receipts API issues it. */
  const receiptFor = async (body: Record<string, unknown>) =>
    (
      await issueAdminStepUpReceipt({} as Env, {
        stepUpId: String(body.step_up_id),
        auth: operator(),
        isSecondFactorActive: async () => true,
        redeemApproval: async () => approval,
        now: NOW,
      })
    ).receipt;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.challenges.clear();
    const actual = await vi.importActual<typeof import('../admin-step-up')>('../admin-step-up');
    mocks.consumeAdminStepUpReceipt.mockImplementation(actual.consumeAdminStepUpReceipt);
    mocks.createAdminStepUpRequirement.mockImplementation(actual.createAdminStepUpRequirement);
    mocks.findActive.mockResolvedValue({ id: 'sf-1', kind: 'webauthn_credential' });
    settings();
    approvers();
  });

  it('reads nothing more and calls no hook when no operation is raised to L3', async () => {
    settings({}, { 'sessions.revoke_all': 'L2', 'client.trust.activate': 'L3' });
    const hooks = allHooks();

    const { status, body } = await run(deletion, operator(), {}, hooks);

    expect(status).toBe(403);
    expect(body).toEqual({
      error: 'step_up_required',
      error_description: 'This operation needs a step-up receipt',
      required_level: 'L2',
      step_up_id: expect.any(String) as string,
      expires_at: NOW + 300_000,
      missing: [],
    });
    expect(mocks.createAdminStepUpRequirement.mock.calls[0][1]).not.toHaveProperty('display');
    expect(mocks.resolveEffectiveSettings).toHaveBeenCalledTimes(1);
    expect(mocks.requireAdapter).not.toHaveBeenCalled();
    expect(mocks.findApprovers).not.toHaveBeenCalled();
    for (const hook of Object.values(hooks)) expect(hook).not.toHaveBeenCalled();
  });

  it('asks an operator whose roles are not listed for L2 only', async () => {
    settings({ 'security.admin_step_up_l3_applies_to_roles': ['ar_viewer'] });
    const hooks = allHooks();

    const { body } = await run(deletion, operator(), {}, hooks);

    expect(body).toMatchObject({ error: 'step_up_required', required_level: 'L2' });
    expect(body).not.toHaveProperty('approval');
    expect(hooks.onApprovalFallback).not.toHaveBeenCalled();
  });

  it('goes by the roles held in the target tenant, not by the session’s', async () => {
    settings({ 'security.admin_step_up_l3_applies_to_roles': ['ar_viewer'] });
    // The session (authenticated for another tenant) has no such role; here the operator does.
    approvers({ operatorRoles: ['ar_viewer'] });
    expect((await run(deletion, operator(), {}, allHooks())).body).toMatchObject({
      required_level: 'L3',
    });
    // ... and the reverse.
    approvers({ operatorRoles: [] });
    expect(
      (await run(deletion, operator({ roles: ['ar_viewer'] }), {}, allHooks())).body
    ).toMatchObject({ required_level: 'L2' });
    // `*` covers an operator with no role there.
    settings();
    expect((await run(deletion, operator(), {}, allHooks())).body).toMatchObject({
      required_level: 'L3',
    });
  });

  it('looks nobody up when the list of roles is empty', async () => {
    settings({ 'security.admin_step_up_l3_applies_to_roles': [] });
    expect((await run(deletion, operator(), {}, allHooks())).body).toMatchObject({
      required_level: 'L2',
    });
    expect(mocks.findApprovers).not.toHaveBeenCalled();
  });

  it('asks the top rank for L2 only, with no fallback, unless the tenant includes it', async () => {
    approvers({ operatorIsTop: true, approvers: [] });
    const hooks = allHooks();
    expect((await run(deletion, operator(), {}, hooks)).body).toMatchObject({
      required_level: 'L2',
    });
    expect(hooks.onApprovalFallback).not.toHaveBeenCalled();

    settings({ 'security.admin_step_up_l3_include_top_rank': true });
    approvers({ operatorIsTop: true });
    expect((await run(deletion, operator(), {}, hooks)).body).toMatchObject({
      required_level: 'L3',
    });
  });

  it('raises an operation whose own level is L1 to L2 when nobody can approve', async () => {
    settings({}, { 'sessions.revoke_all': 'L3' });
    approvers({ approvers: [] });
    const hooks = allHooks();
    expect((await run(revokeAll, operator(), {}, hooks)).body).toMatchObject({
      error: 'step_up_required',
      required_level: 'L2',
    });
  });

  it('falls back to L2 without an approver only once that is recorded', async () => {
    approvers({ approvers: [] });
    const hooks = allHooks();

    const { status, body } = await run(deletion, operator(), {}, hooks);

    expect(status).toBe(403);
    expect(body).toMatchObject({ error: 'step_up_required', required_level: 'L2' });
    // Asking for the receipt is not going ahead: nothing is recorded yet.
    expect(hooks.onApprovalFallback).not.toHaveBeenCalled();
    const receipt = await receiptFor(body);
    const done = await run(deletion, operator(), presented(receipt), hooks);
    expect(done.status).toBe(200);
    expect(hooks.onApprovalFallback).toHaveBeenCalledTimes(1);
    expect(hooks.onApprovalFallback).toHaveBeenCalledWith(expect.anything(), {
      operation: 'tenant.delete',
      operations: ['tenant.delete'],
      targetTenantId: 'tenant-a',
      operatorId: 'admin-1',
      configured: 'L3',
    });
    // A replayed receipt is refused, so it records nothing.
    expect((await run(deletion, operator(), presented(receipt), hooks)).status).toBe(403);
    expect(hooks.onApprovalFallback).toHaveBeenCalledTimes(1);
    expect(hooks.onApprovalUsed).not.toHaveBeenCalled();
  });

  it('refuses on the first pass when there is no fallback hook', async () => {
    approvers({ approvers: [] });
    const { status, body } = await run(deletion, operator(), {}, {});
    expect(status).toBe(503);
    expect(body).toMatchObject({ error: 'step_up_unavailable' });
    expect(mocks.createAdminStepUpRequirement).not.toHaveBeenCalled();
  });

  it.each([
    ['answers false', { onApprovalFallback: vi.fn(async () => false) }],
    [
      'throws',
      {
        onApprovalFallback: vi.fn(async () => {
          throw new Error('audit down');
        }),
      },
    ],
  ])('refuses without an approver when the fallback hook %s', async (_label, hooks) => {
    approvers({ approvers: [] });
    const asked = await run(deletion, operator(), {}, hooks);
    expect(asked.status).toBe(403);
    const receipt = await receiptFor(asked.body);
    const { status, body } = await run(deletion, operator(), presented(receipt), hooks);
    expect(status).toBe(503);
    expect(body).toMatchObject({ error: 'step_up_unavailable' });
    expect(mocks.challenges.has(receipt)).toBe(false);
  });

  it('takes a truncated lookup as an approver being there', async () => {
    approvers({ approvers: [], truncated: true });
    const hooks = allHooks();
    expect((await run(deletion, operator(), {}, hooks)).body).toMatchObject({
      required_level: 'L3',
    });
    expect(hooks.onApprovalFallback).not.toHaveBeenCalled();
  });

  it('waits for an approver who has no allowed second factor, and never falls back', async () => {
    approvers({ approvers: [], awaitingFactor: [{ adminUserId: 'boss', form: 'escalation' }] });
    const hooks = allHooks();
    const asked = await run(deletion, operator(), {}, hooks);
    expect(asked).toMatchObject({ status: 403, body: { required_level: 'L3' } });
    // An L2 receipt from an earlier fallback does not get past it either.
    approvers({ approvers: [] });
    const receipt = await receiptFor((await run(deletion, operator(), {}, hooks)).body);
    approvers({ approvers: [], awaitingFactor: [{ adminUserId: 'boss', form: 'escalation' }] });
    expect(await run(deletion, operator(), presented(receipt), hooks)).toMatchObject({
      status: 403,
      body: { required_level: 'L3' },
    });
    expect(hooks.onApprovalFallback).not.toHaveBeenCalled();
  });

  it('shows the approver the targets when the operation has no summary of its own', async () => {
    const shown = async (descriptor: Parameters<typeof requireAdminStepUp>[1]) => {
      const { body } = await run(descriptor, operator(), {}, allHooks());
      return (
        await peekAdminStepUpRequirement({} as Env, {
          stepUpId: String(body.step_up_id),
          auth: operator(),
          now: NOW,
        })
      ).display;
    };
    expect(await shown({ ...deleteTenant, targetIds: ['t-1', 't-2', 't-1'] })).toEqual({
      target: 't-1, t-2',
    });
    expect(await shown({ ...deletion, targetIds: ['t-1'] })).toEqual(summary);
    expect(await shown({ ...deleteTenant, approvalSummary: {}, targetIds: ['t-1'] })).toEqual({
      target: 't-1',
    });
    expect(await shown(deleteTenant)).toBeUndefined();
    // A cut list says how much is missing.
    const many = Array.from({ length: 50 }, (_, index) => `target-${index + 10}`);
    expect((await shown({ ...deleteTenant, targetIds: many }))?.target).toMatch(
      /^target-10, .*target-27 \(\+32\)$/u
    );
    expect((await shown({ ...deleteTenant, targetIds: ['x'.repeat(300), 'y'] }))?.target).toBe(
      `${'x'.repeat(200)}… (+1)`
    );
  });

  it('refuses with the state of the approval, leaving a requirement that describes it', async () => {
    settings({ 'security.admin_second_factor_allowed_kinds': ['hardware', 'totp'] });
    const hooks = allHooks();

    const { status, body } = await run(
      deletion,
      operator({ secondFactorId: undefined }),
      {},
      hooks
    );

    expect(status).toBe(403);
    expect(body).toEqual({
      error: 'step_up_required',
      error_description: 'This operation needs a step-up receipt',
      required_level: 'L3',
      step_up_id: expect.any(String) as string,
      expires_at: NOW + 300_000,
      missing: ['second_factor'],
      approval: { status: 'pending', request_id: 'apr_1', expires_at: NOW + 1, form: null },
    });
    const binding = {
      adminUserId: 'admin-1',
      sessionId: 'sess-1',
      homeTenantId: 'default',
      targetTenantId: 'tenant-a',
      level: 'L3',
      operation: 'tenant.delete',
      operationHash: await createAdminStepUpOperationHash(deleteTenant),
      display: summary,
    };
    expect(hooks.findApproval).toHaveBeenCalledWith(expect.anything(), binding);
    expect(
      await peekAdminStepUpRequirement({} as Env, {
        stepUpId: String(body.step_up_id),
        auth: operator(),
        now: NOW,
      })
    ).toEqual(binding);
    expect(mocks.findApprovers).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        targetTenantId: 'tenant-a',
        operator: { userId: 'admin-1' },
        allowedKinds: ['hardware', 'totp'],
        now: NOW,
      })
    );
  });

  it('says there is no approval without a findApproval hook, and refuses when it throws', async () => {
    expect((await run(deletion, operator())).body).toMatchObject({
      required_level: 'L3',
      approval: { status: 'none', request_id: null, expires_at: null, form: null },
    });
    mocks.createAdminStepUpRequirement.mockClear();
    const failed = await run(
      deletion,
      operator(),
      {},
      {
        findApproval: async () => {
          throw new Error('db down');
        },
      }
    );
    expect(failed).toMatchObject({ status: 503, body: { error: 'step_up_unavailable' } });
    expect(mocks.createAdminStepUpRequirement).not.toHaveBeenCalled();
  });

  it('accepts an L3 receipt once and reports the approval it used', async () => {
    const hooks = allHooks();
    const receipt = await receiptFor((await run(deletion, operator(), {}, hooks)).body);
    expect(hooks.onApprovalUsed).not.toHaveBeenCalled();

    const done = await run(deletion, operator(), presented(receipt), hooks);

    expect(done).toEqual({ status: 200, body: { ran: true } });
    expect(hooks.onApprovalUsed).toHaveBeenCalledTimes(1);
    expect(hooks.onApprovalUsed).toHaveBeenCalledWith(expect.anything(), {
      binding: expect.objectContaining({ level: 'L3', approval, display: summary }) as unknown,
    });

    const replay = await run(deletion, operator(), presented(receipt), hooks);
    expect(replay).toMatchObject({ status: 403, body: { required_level: 'L3' } });
    expect(hooks.onApprovalUsed).toHaveBeenCalledTimes(1);
  });

  it('does not proceed when the use of the approval cannot be recorded', async () => {
    const hooks = allHooks();
    hooks.onApprovalUsed.mockRejectedValue(new Error('audit down'));
    const receipt = await receiptFor((await run(deletion, operator(), {}, hooks)).body);

    // Without the hook the receipt is not even spent.
    expect(await run(deletion, operator(), presented(receipt))).toMatchObject({
      status: 503,
      body: { error: 'step_up_unavailable' },
    });
    expect(mocks.challenges.has(receipt)).toBe(true);

    expect(await run(deletion, operator(), presented(receipt), hooks)).toMatchObject({
      status: 503,
      body: { error: 'step_up_unavailable' },
    });
    expect(mocks.challenges.has(receipt)).toBe(false);
  });

  it('refuses an L2 receipt issued under a fallback once an approver exists', async () => {
    approvers({ approvers: [] });
    const hooks = allHooks();
    const receipt = await receiptFor((await run(deletion, operator(), {}, hooks)).body);
    approvers();

    const { status, body } = await run(deletion, operator(), presented(receipt), hooks);

    expect(status).toBe(403);
    expect(body).toMatchObject({ error: 'step_up_required', required_level: 'L3' });
    expect(hooks.onApprovalUsed).not.toHaveBeenCalled();
  });

  it('refuses an L3 receipt where L2 is what is required', async () => {
    const hooks = allHooks();
    const receipt = await receiptFor((await run(deletion, operator(), {}, hooks)).body);
    settings({}, {});

    expect(await run(deletion, operator(), presented(receipt), hooks)).toMatchObject({
      status: 403,
      body: { required_level: 'L2' },
    });
    expect(hooks.onApprovalUsed).not.toHaveBeenCalled();
  });

  it('does not spend an L3 receipt once the second factor behind it was revoked', async () => {
    const hooks = allHooks();
    const receipt = await receiptFor((await run(deletion, operator(), {}, hooks)).body);
    mocks.findActive.mockResolvedValue(null);

    expect((await run(deletion, operator(), presented(receipt), hooks)).status).toBe(403);
    expect(mocks.challenges.has(receipt)).toBe(true);
  });

  it('applies L3 that arrives through another operation of the request', async () => {
    settings({}, { 'audit.retention.shorten': 'L3' });
    const compound = {
      operation: 'webhook.destination.update' as const,
      targetTenantId: 'tenant-a',
      alsoCovers: ['audit.retention.shorten' as const],
    };
    const hooks = allHooks();

    const { body } = await run(compound, operator(), {}, hooks);

    expect(body).toMatchObject({ required_level: 'L3' });
    expect(
      await peekAdminStepUpRequirement({} as Env, {
        stepUpId: String(body.step_up_id),
        auth: operator(),
        now: NOW,
      })
    ).toMatchObject({
      operation: 'webhook.destination.update',
      alsoCovers: ['audit.retention.shorten'],
    });
    const done = await run(compound, operator(), presented(await receiptFor(body)), hooks);
    expect(done.status).toBe(200);
  });

  it('refuses a stored requirement naming an unknown operation', async () => {
    const { body } = await run(deletion, operator());
    const stored = mocks.challenges.get(String(body.step_up_id));
    (stored?.metadata as Record<string, unknown>).alsoCovers = ['no.such.operation'];
    await expect(receiptFor(body)).rejects.toMatchObject({ code: 'invalid_step_up' });
  });

  it('keeps the machine exemption and the refusal of other machines', async () => {
    const machine = (permissions: string[]) =>
      human({
        authMethod: 'machine_access_token',
        actorType: 'machine',
        sessionId: undefined,
        permissions,
      });
    expect(
      (await run(deletion, machine(['admin:step_up_exempt:tenant.delete']), {}, allHooks())).status
    ).toBe(200);
    expect(await run(deletion, machine(['*']), {}, allHooks())).toMatchObject({
      status: 403,
      body: { error: 'step_up_human_required', required_level: 'L3' },
    });
    expect(mocks.findApprovers).not.toHaveBeenCalled();
  });

  it('is off with enforcement, except for an always-enforced operation raised to L3', async () => {
    settings(
      { 'security.admin_step_up_enforced': false },
      { ...RAISED, 'admin_step_up.policy.relax': 'L3' }
    );
    expect((await run(deletion, operator(), {}, allHooks())).status).toBe(200);
    expect(mocks.findApprovers).not.toHaveBeenCalled();

    const relax = { operation: 'admin_step_up.policy.relax' as const, targetTenantId: 'tenant-a' };
    expect(await run(relax, operator(), {}, allHooks())).toMatchObject({
      status: 403,
      body: { required_level: 'L3' },
    });
  });

  it.each([
    ['the settings', () => mocks.resolveEffectiveSettings.mockRejectedValue(new Error('KV down'))],
    ['the approvers', () => mocks.findApprovers.mockRejectedValue(new Error('D1 down'))],
    [
      'the admin database',
      () =>
        mocks.requireAdapter.mockImplementationOnce(() => {
          throw new Error('DB_ADMIN is not configured');
        }),
    ],
  ])('refuses when %s cannot be read', async (_label, fail) => {
    fail();
    const hooks = allHooks();
    expect(await run(deletion, operator(), {}, hooks)).toMatchObject({
      status: 503,
      body: { error: 'step_up_unavailable' },
    });
    expect(hooks.onApprovalFallback).not.toHaveBeenCalled();
  });

  it('says for an operator what applies and why', async () => {
    const resolve = async () =>
      resolveAdminStepUpLevelForActor({} as Env, {
        operations: ['tenant.delete'],
        policy: await readAdminStepUpPolicy({} as Env, 'tenant-a'),
        auth: operator(),
        targetTenantId: 'tenant-a',
        now: NOW,
      });
    expect(await resolve()).toEqual({ level: 'L3', configured: 'L3', l3: 'required' });
    approvers({ approvers: [] });
    expect(await resolve()).toEqual({
      level: 'L2',
      configured: 'L3',
      l3: 'fallback_no_approver',
    });
    approvers({ operatorIsTop: true });
    expect(await resolve()).toEqual({ level: 'L2', configured: 'L3', l3: 'not_applicable' });
    settings({}, {});
    expect(await resolve()).toEqual({ level: 'L2', configured: 'L2', l3: 'not_configured' });
  });

  it('gives the effective level with and without what is known of the operator', () => {
    const policy = { overrides: RAISED, enforced: undefined, allowedKinds: undefined, l3: {} };
    const level = (actor?: { applies: boolean; approverAvailable: boolean }) =>
      effectiveAdminStepUpLevel('tenant.delete', policy, actor);
    expect(level()).toBe('L3');
    expect(level({ applies: true, approverAvailable: true })).toBe('L3');
    expect(level({ applies: true, approverAvailable: false })).toBe('L2');
    expect(level({ applies: false, approverAvailable: true })).toBe('L2');
    expect(
      effectiveAdminStepUpLevel('sessions.revoke_all', policy, {
        applies: false,
        approverAvailable: false,
      })
    ).toBe('L1');
  });

  describe('operations that can take an approver away', () => {
    const suspend = {
      operation: 'admin.account.suspend' as const,
      targetTenantId: 'tenant-a',
      targetIds: ['boss'],
    };
    const revoke = { ...suspend, operation: 'admin.role.revoke' as const };
    const machine = (permissions: string[]) =>
      human({
        authMethod: 'machine_access_token',
        actorType: 'machine',
        sessionId: undefined,
        permissions,
      });

    it.each([
      ['no override', null],
      ['overrides below L3', { 'tenant.delete': 'L2', 'sessions.revoke_all': 'L2' }],
    ])('keep their own level with %s, reading only the policy', async (_label, overrides) => {
      settings({}, overrides);
      const hooks = allHooks();
      // Any caller the route let in: no fresh passkey, no session, a machine without an exemption.
      for (const auth of [human({ authenticationTimeMs: 0 }), machine([]), null]) {
        expect(await run(suspend, auth, {}, hooks)).toEqual({ status: 200, body: { ran: true } });
      }
      expect((await run(revoke, operator(), {}, hooks)).body).toMatchObject({
        required_level: 'L2',
      });
      expect(mocks.resolveEffectiveSettings).toHaveBeenCalledTimes(4);
      expect(mocks.requireAdapter).not.toHaveBeenCalled();
      expect(mocks.findApprovers).not.toHaveBeenCalled();
      for (const hook of Object.values(hooks)) expect(hook).not.toHaveBeenCalled();
    });

    it('are L3 once any operation is', async () => {
      const summarize = vi.fn(async () => summary);
      for (const descriptor of [suspend, revoke]) {
        const { status, body } = await run(
          { ...descriptor, approvalSummary: summarize },
          operator(),
          {},
          allHooks()
        );
        expect(status).toBe(403);
        expect(body).toMatchObject({ required_level: 'L3', approval: { status: 'pending' } });
        const requirement = await peekAdminStepUpRequirement({} as Env, {
          stepUpId: String(body.step_up_id),
          auth: operator(),
          now: NOW,
        });
        expect(requirement.display).toEqual(summary);
      }
      expect(await run(suspend, machine(['*']), {}, allHooks())).toMatchObject({
        status: 403,
        body: { error: 'step_up_human_required', required_level: 'L3' },
      });
      expect(
        (await run(suspend, machine(['admin:step_up_exempt:admin.account.suspend']))).status
      ).toBe(200);
    });

    it('include relaxing the policy, also with enforcement off', async () => {
      const relax = { ...suspend, operation: 'admin_step_up.policy.relax' as const };
      for (const values of [{}, { 'security.admin_step_up_enforced': false }]) {
        settings(values);
        expect((await run(relax, operator(), {}, allHooks())).body).toMatchObject({
          required_level: 'L3',
        });
        settings(values, {});
        expect((await run(relax, operator(), {}, allHooks())).body).toMatchObject({
          required_level: 'L2',
        });
      }
    });

    it('follow the other L3 rules: who it applies to, and the recorded fallback', async () => {
      const hooks = allHooks();
      settings({ 'security.admin_step_up_l3_applies_to_roles': ['ar_viewer'] });
      expect((await run(suspend, operator(), {}, hooks)).body).toMatchObject({
        required_level: 'L2',
      });
      settings();
      approvers({ approvers: [] });
      const { body } = await run(suspend, operator(), {}, hooks);
      expect(body).toMatchObject({ required_level: 'L2' });
      expect(
        (await run(suspend, operator(), presented(await receiptFor(body)), hooks)).status
      ).toBe(200);
      expect(hooks.onApprovalFallback).toHaveBeenCalledTimes(1);
    });

    it.each([
      ['L1', {}, 'L1'],
      ['L2', {}, 'L2'],
      ['L3', {}, 'L3'],
      ['L1', RAISED, 'L3'],
      ['L2', RAISED, 'L3'],
    ])('raised to %s with %j are %s', async (own, others, expected) => {
      settings({}, { ...others, 'admin.account.suspend': own });
      const { body } = await run(suspend, operator({ authenticationTimeMs: 0 }), {}, allHooks());
      expect(body).toMatchObject({ required_level: expected });
    });

    it('raise a request they are part of, and ask no exemption where they need nothing', async () => {
      const grant = {
        operation: 'admin.role.grant' as const,
        targetTenantId: 'tenant-a',
        alsoCovers: ['admin.role_assignment.shorten' as const],
      };
      const exempt = machine(['admin:step_up_exempt:admin.role.grant']);
      expect((await run(grant, operator(), {}, allHooks())).body).toMatchObject({
        required_level: 'L3',
      });
      expect((await run(grant, exempt)).status).toBe(403);
      settings({}, {});
      expect((await run(grant, operator(), {}, allHooks())).body).toMatchObject({
        required_level: 'L2',
      });
      expect((await run(grant, exempt)).status).toBe(200);
    });

    it('keep their own level for an operation that touches only the operator', async () => {
      const own = { onlyAffectsAdminId: 'admin-1' };
      expect((await run({ ...suspend, ...own }, operator())).status).toBe(200);
      expect((await run({ ...revoke, ...own }, operator())).body).toMatchObject({
        required_level: 'L2',
      });
      expect(
        (await run({ ...suspend, onlyAffectsAdminId: 'boss' }, operator(), {}, allHooks())).body
      ).toMatchObject({ required_level: 'L3' });
      // A level the tenant gave the operation itself still holds.
      settings({}, { 'admin.account.suspend': 'L3' });
      expect((await run({ ...suspend, ...own }, operator(), {}, allHooks())).body).toMatchObject({
        required_level: 'L3',
      });
    });

    it('refuse when what the approver would see cannot be read', async () => {
      const approvalSummary = async () => {
        throw new Error('D1 down');
      };
      expect(await run({ ...suspend, approvalSummary }, operator(), {}, allHooks())).toMatchObject({
        status: 503,
        body: { error: 'step_up_unavailable' },
      });
    });

    it('show in the effective levels', () => {
      const level = (overrides: unknown, enforced?: boolean) =>
        effectiveAdminStepUpLevel('admin.account.suspend', {
          overrides,
          enforced,
          allowedKinds: undefined,
          l3: {},
        });
      expect(level({})).toBe('L0');
      expect(level(RAISED)).toBe('L3');
      expect(level(RAISED, false)).toBe('L0');
      // An L3 that is not allowed is no use of L3.
      expect(level({ 'admin_step_up.approval.decide': 'L3' })).toBe('L0');
    });
  });
});
