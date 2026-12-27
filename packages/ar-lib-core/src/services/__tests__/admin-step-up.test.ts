import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Challenge, StoreChallengeRequest } from '../../durable-objects/ChallengeStore';
import type { AdminAuthContext } from '../../types/admin';
import type { Env } from '../../types/env';

// One in-memory ChallengeStore with the Durable Object's checks: type, tenant, single consume.
const challenges = vi.hoisted(() => new Map<string, Challenge>());

vi.mock('../../utils/challenge-sharding', () => ({
  getChallengeStoreByChallengeId: vi.fn(async () => ({
    storeChallengeRpc: async (request: StoreChallengeRequest) => {
      const now = Date.now();
      challenges.set(request.id, {
        id: request.id,
        tenantId: request.tenantId,
        type: request.type,
        userId: request.userId,
        challenge: request.challenge,
        metadata: request.metadata,
        createdAt: now,
        expiresAt: Math.min(now + request.ttl * 1000, request.notAfterMs ?? Infinity),
        consumed: false,
      });
      return { success: true };
    },
    getChallengeRpc: async (id: string) => challenges.get(id) ?? null,
    consumeChallengeRpc: async (request: { id: string; tenantId: string; type: string }) => {
      const challenge = challenges.get(request.id);
      if (
        !challenge ||
        challenge.type !== request.type ||
        challenge.tenantId !== request.tenantId ||
        challenge.consumed ||
        challenge.expiresAt <= Date.now()
      ) {
        throw new Error('Challenge not found or already consumed');
      }
      challenge.consumed = true;
      return {
        challenge: challenge.challenge,
        userId: challenge.userId,
        metadata: challenge.metadata,
      };
    },
  })),
}));

import {
  ADMIN_STEP_UP_ALWAYS_ENFORCED,
  ADMIN_STEP_UP_EVIDENCE_WINDOW_MS,
  ADMIN_STEP_UP_LEVEL_RANK,
  ADMIN_STEP_UP_OPERATIONS,
  ADMIN_STEP_UP_RECEIPT_TTL_SECONDS,
  AdminStepUpError,
  adminStepUpL3Allowed,
  adminStepUpL3AppliesToRolesProblem,
  adminStepUpOverridesProblem,
  consumeAdminStepUpReceipt,
  createAdminStepUpOperationHash,
  createAdminStepUpRequirement,
  describeAdminStepUpFreshness,
  evaluateAdminStepUpEvidence,
  issueAdminStepUpReceipt,
  maxAdminStepUpLevel,
  peekAdminStepUpRequirement,
  resolveAdminStepUpLevel,
  adminSecondFactorAllowedKindsProblem,
  adminSecondFactorStrength,
  isAdminSecondFactorKindAllowed,
  resolveAdminSecondFactorAllowedKinds,
  widensAdminSecondFactorKinds,
  type AdminStepUpBinding,
  type AdminStepUpLevel,
  type AdminStepUpOperation,
} from '../admin-step-up';

const env = {} as Env;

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
    authenticationTimeMs: Date.now(),
    ...overrides,
  };
}

function binding(overrides: Partial<AdminStepUpBinding> = {}): AdminStepUpBinding {
  return {
    adminUserId: 'admin-1',
    sessionId: 'sess-1',
    homeTenantId: 'default',
    targetTenantId: 'tenant-a',
    level: 'L1',
    operation: 'sessions.revoke_all',
    operationHash: 'hash-1',
    ...overrides,
  };
}

async function errorOf(promise: Promise<unknown>): Promise<AdminStepUpError> {
  const error = await promise.then(
    () => null,
    (failure: unknown) => failure
  );
  expect(error).toBeInstanceOf(AdminStepUpError);
  return error as AdminStepUpError;
}

describe('admin step-up policy', () => {
  it('splits federation activation and containment while retaining the compatibility operation', () => {
    expect(resolveAdminStepUpLevel('federation.trust.activate')).toBe('L2');
    expect(resolveAdminStepUpLevel('federation.trust.disable')).toBe('L1');
    expect(resolveAdminStepUpLevel('federation.trust.update')).toBe('L2');
    expect(ADMIN_STEP_UP_ALWAYS_ENFORCED.has('federation.trust.activate')).toBe(
      ADMIN_STEP_UP_ALWAYS_ENFORCED.has('federation.trust.update')
    );
    expect(adminStepUpOverridesProblem({ 'federation.trust.activate': 'L1' })).toContain(
      'cannot be lowered'
    );
    expect(adminStepUpOverridesProblem({ 'federation.trust.disable': 'L2' })).toBeNull();
  });

  it('inherits legacy federation overrides until a valid new override is explicitly set', () => {
    const legacy = { 'federation.trust.update': 'L2' };
    expect(resolveAdminStepUpLevel('federation.trust.disable', legacy)).toBe('L2');
    expect(resolveAdminStepUpLevel('federation.trust.activate', legacy)).toBe('L2');
    expect(
      resolveAdminStepUpLevel('federation.trust.disable', {
        ...legacy,
        'federation.trust.disable': 'L1',
      })
    ).toBe('L1');
    expect(
      resolveAdminStepUpLevel('federation.trust.disable', {
        ...legacy,
        'federation.trust.disable': 'invalid',
      })
    ).toBe('L2');
    expect(
      resolveAdminStepUpLevel('federation.trust.disable', {
        ...legacy,
        'federation.trust.disable': null,
      })
    ).toBe('L2');
    expect(resolveAdminStepUpLevel('federation.trust.disable')).toBe('L1');
  });

  it('uses the catalog level and lets a tenant only raise it', () => {
    expect(resolveAdminStepUpLevel('sessions.revoke_all')).toBe('L1');
    expect(resolveAdminStepUpLevel('sessions.revoke_all', { 'sessions.revoke_all': 'L2' })).toBe(
      'L2'
    );
    expect(resolveAdminStepUpLevel('tenant.delete', { 'tenant.delete': 'L1' })).toBe('L2');
    expect(resolveAdminStepUpLevel('tenant.delete', { 'tenant.delete': 'L0' })).toBe('L2');
    expect(resolveAdminStepUpLevel('tenant.delete', 'not a map')).toBe('L2');
  });

  it.each([
    [{}, null],
    [{ 'sessions.revoke_all': 'L2' }, null],
    [{ 'tenant.delete': 'L2' }, null],
    [[], 'must be an object'],
    [null, 'must be an object'],
    [{ 'users.list': 'L2' }, 'unknown operation'],
    [{ 'sessions.revoke_all': 'L3' }, null],
    [{ 'tenant.delete': 'L3', 'admin_step_up.policy.relax': 'L3' }, null],
    [{ 'admin_step_up.approval.decide': 'L2' }, null],
    [{ 'admin_step_up.approval.decide': 'L3' }, 'cannot be raised to L3'],
    [{ 'sessions.revoke_all': 'L4' }, 'must be L1, L2 or L3'],
    [{ 'sessions.revoke_all': 'L0' }, 'must be L1, L2 or L3'],
    [{ 'tenant.delete': 'L1' }, 'cannot be lowered'],
  ])('checks the overrides %j', (value, problem) => {
    const result = adminStepUpOverridesProblem(value);
    if (problem === null) expect(result).toBeNull();
    else expect(result).toContain(problem);
  });
});

describe('L3 in the policy', () => {
  const operations = Object.keys(ADMIN_STEP_UP_OPERATIONS) as AdminStepUpOperation[];

  it('orders the levels in one table', () => {
    const levels: AdminStepUpLevel[] = ['L0', 'L1', 'L2', 'L3'];
    expect(levels.map((level) => ADMIN_STEP_UP_LEVEL_RANK[level])).toEqual([0, 1, 2, 3]);
    expect(maxAdminStepUpLevel<AdminStepUpLevel>('L1', 'L3')).toBe('L3');
    expect(maxAdminStepUpLevel<AdminStepUpLevel>('L3', 'L2')).toBe('L3');
    expect(maxAdminStepUpLevel<AdminStepUpLevel>('L0', 'L0')).toBe('L0');
  });

  it('has no operation at L3 in the catalog, and none resolved to it without an override', () => {
    for (const operation of operations) {
      expect(ADMIN_STEP_UP_OPERATIONS[operation]).not.toBe('L3');
      expect(resolveAdminStepUpLevel(operation, {})).not.toBe('L3');
    }
  });

  it('needs L3 to relax the policy while any operation is L3, whatever its own entry says', () => {
    const relax = 'admin_step_up.policy.relax';
    for (const overrides of [undefined, {}, { 'tenant.delete': 'L2' }]) {
      expect(resolveAdminStepUpLevel(relax, overrides)).toBe('L2');
    }
    expect(resolveAdminStepUpLevel(relax, { 'tenant.delete': 'L3' })).toBe('L3');
    expect(resolveAdminStepUpLevel(relax, { 'tenant.delete': 'L3', [relax]: 'L2' })).toBe('L3');
    // An L3 stored where none is allowed is no use of L3.
    expect(resolveAdminStepUpLevel(relax, { 'admin_step_up.approval.decide': 'L3' })).toBe('L2');
  });

  it('raises every operation to L3 but the approval itself', () => {
    for (const operation of operations) {
      const allowed = operation !== 'admin_step_up.approval.decide';
      expect(adminStepUpL3Allowed(operation)).toBe(allowed);
      // A stored L3 the validator would have refused still reads as L2, never lower.
      expect(resolveAdminStepUpLevel(operation, { [operation]: 'L3' })).toBe(allowed ? 'L3' : 'L2');
    }
  });

  it('hands a legacy federation L3 down like any other raise', () => {
    const legacy = { 'federation.trust.update': 'L3' };
    expect(resolveAdminStepUpLevel('federation.trust.activate', legacy)).toBe('L3');
    expect(resolveAdminStepUpLevel('federation.trust.disable', legacy)).toBe('L3');
  });

  it.each([
    [['*'], null],
    [[], null],
    [['ar_tenant_admin', 'ar_viewer'], null],
    [Array.from({ length: 50 }, (_, index) => `role_${index}`), null],
    [Array.from({ length: 51 }, (_, index) => `role_${index}`), 'at most 50'],
    [['ar_viewer', 'ar_viewer'], 'listed twice'],
    [['*', '*'], 'listed twice'],
    [[''], 'must be a role name'],
    [[' ar_viewer'], 'must be a role name'],
    [[1], 'must be a role name'],
    ['*', 'must be a list'],
    [null, 'must be a list'],
    [{ '*': true }, 'must be a list'],
  ])('checks the roles L3 applies to %j', (value, problem) => {
    const result = adminStepUpL3AppliesToRolesProblem(value);
    if (problem === null) expect(result).toBeNull();
    else expect(result).toContain(problem);
  });
});

describe('allowed second-factor kinds', () => {
  it('maps every stored kind to a strength and refuses unknown ones', () => {
    expect(adminSecondFactorStrength('webauthn_credential')).toBe('hardware');
    expect(adminSecondFactorStrength('keyring_holder_key')).toBe('hardware');
    expect(adminSecondFactorStrength('totp')).toBe('totp');
    expect(adminSecondFactorStrength('platform_synced')).toBeNull();
    expect(adminSecondFactorStrength('')).toBeNull();
  });

  it('accepts lists of known strengths that include hardware', () => {
    expect(adminSecondFactorAllowedKindsProblem(['hardware'])).toBeNull();
    expect(adminSecondFactorAllowedKindsProblem(['hardware', 'totp'])).toBeNull();
    expect(adminSecondFactorAllowedKindsProblem(['totp', 'hardware'])).toBeNull();
  });

  it('refuses a list that is empty, lacks hardware, repeats or names an unknown kind', () => {
    expect(adminSecondFactorAllowedKindsProblem([])).toMatch(/must include hardware/);
    expect(adminSecondFactorAllowedKindsProblem(['totp'])).toMatch(/must include hardware/);
    expect(adminSecondFactorAllowedKindsProblem(['hardware', 'hardware'])).toMatch(/twice/);
    expect(adminSecondFactorAllowedKindsProblem(['hardware', 'sms'])).toMatch(/unknown kind sms/);
    expect(adminSecondFactorAllowedKindsProblem(['hardware', 1])).toMatch(/unknown kind number/);
    expect(adminSecondFactorAllowedKindsProblem('hardware')).toMatch(/must be a list/);
    expect(adminSecondFactorAllowedKindsProblem(null)).toMatch(/must be a list/);
    expect(adminSecondFactorAllowedKindsProblem({ hardware: true })).toMatch(/must be a list/);
  });

  it('reads anything unreadable as hardware only, never as wider', () => {
    for (const value of [undefined, null, 'totp', [], ['totp'], ['hardware', 'sms'], {}]) {
      expect([...resolveAdminSecondFactorAllowedKinds(value)]).toEqual(['hardware']);
    }
    expect([...resolveAdminSecondFactorAllowedKinds(['hardware', 'totp'])].sort()).toEqual([
      'hardware',
      'totp',
    ]);
  });

  it('allows a factor only when its strength is listed', () => {
    const hardwareOnly = resolveAdminSecondFactorAllowedKinds(['hardware']);
    const both = resolveAdminSecondFactorAllowedKinds(['hardware', 'totp']);
    expect(isAdminSecondFactorKindAllowed('webauthn_credential', hardwareOnly)).toBe(true);
    expect(isAdminSecondFactorKindAllowed('keyring_holder_key', hardwareOnly)).toBe(true);
    expect(isAdminSecondFactorKindAllowed('totp', hardwareOnly)).toBe(false);
    expect(isAdminSecondFactorKindAllowed('totp', both)).toBe(true);
    // A kind this code does not know never satisfies L2.
    expect(isAdminSecondFactorKindAllowed('sms', both)).toBe(false);
  });

  it('tells a change that adds a strength from one that does not', () => {
    expect(widensAdminSecondFactorKinds(['hardware'], ['hardware', 'totp'])).toBe(true);
    // Not set yet reads as the default, so adding totp widens it.
    expect(widensAdminSecondFactorKinds(undefined, ['hardware', 'totp'])).toBe(true);
    expect(widensAdminSecondFactorKinds(['hardware', 'totp'], ['hardware'])).toBe(false);
    expect(widensAdminSecondFactorKinds(['hardware', 'totp'], ['totp', 'hardware'])).toBe(false);
    expect(widensAdminSecondFactorKinds(['hardware'], ['hardware'])).toBe(false);
    // An invalid new value reads as hardware only: it cannot widen.
    expect(widensAdminSecondFactorKinds(['hardware'], ['totp'])).toBe(false);
  });
});

describe('createAdminStepUpOperationHash', () => {
  const base = {
    operation: 'admin.role.grant' as const,
    targetTenantId: 'tenant-a',
    targetIds: ['user-1', 'user-2'],
    params: { role: 'ar_tenant_admin', scope: { kind: 'tenant', id: 'tenant-a' } },
  };

  it('ignores key order, target order and duplicate targets', async () => {
    const hash = await createAdminStepUpOperationHash(base);
    await expect(
      createAdminStepUpOperationHash({
        targetIds: ['user-2', 'user-1', 'user-2'],
        params: { scope: { id: 'tenant-a', kind: 'tenant' }, role: 'ar_tenant_admin' },
        targetTenantId: 'tenant-a',
        operation: 'admin.role.grant',
      })
    ).resolves.toBe(hash);
  });

  it('leaves out what an approver is shown', async () => {
    const hash = await createAdminStepUpOperationHash(base);
    await expect(
      createAdminStepUpOperationHash({ ...base, approvalSummary: { role: 'ar_tenant_admin' } })
    ).resolves.toBe(hash);
  });

  it('keeps a __proto__ key in the parameters', async () => {
    const hashOf = (params: Record<string, unknown>) =>
      createAdminStepUpOperationHash({ ...base, params });
    const parse = (json: string): Record<string, unknown> =>
      JSON.parse(json) as Record<string, unknown>;
    const enabled = await hashOf(parse('{"config":{"__proto__":{"enabled":true}}}'));

    await expect(hashOf(parse('{"config":{"__proto__":{"enabled":false}}}'))).resolves.not.toBe(
      enabled
    );
    await expect(hashOf({ config: {} })).resolves.not.toBe(enabled);
  });

  it.each([
    ['operation', { operation: 'admin.role.revoke' as const }],
    ['target tenant', { targetTenantId: 'tenant-b' }],
    ['targets', { targetIds: ['user-1'] }],
    ['parameters', { params: { ...base.params, role: 'ar_viewer' } }],
    ['version', { resourceVersion: 3 }],
  ])('changes with the %s', async (_label, change) => {
    const hash = await createAdminStepUpOperationHash(base);
    await expect(createAdminStepUpOperationHash({ ...base, ...change })).resolves.not.toBe(hash);
  });
});

describe('evaluateAdminStepUpEvidence', () => {
  const now = 10_000_000;

  it('accepts a passkey inside the window for L1', () => {
    expect(
      evaluateAdminStepUpEvidence(human({ authenticationTimeMs: now - 1000 }), 'L1', now)
    ).toEqual({ missing: [], freshUntil: now - 1000 + ADMIN_STEP_UP_EVIDENCE_WINDOW_MS });
  });

  it.each([
    ['an old passkey', { authenticationTimeMs: now - ADMIN_STEP_UP_EVIDENCE_WINDOW_MS }],
    ['a passkey time in the future', { authenticationTimeMs: now + 1 }],
    ['no recorded time', { authenticationTimeMs: undefined }],
    ['a session without MFA', { mfaVerified: false }],
  ])('asks for a passkey with %s', (_label, overrides) => {
    expect(evaluateAdminStepUpEvidence(human(overrides), 'L1', now).missing).toEqual(['passkey']);
  });

  it('asks for a second factor on L2 when the session has none', () => {
    expect(
      evaluateAdminStepUpEvidence(human({ authenticationTimeMs: now }), 'L2', now).missing
    ).toEqual(['second_factor']);
  });

  it('meets L2 with both factors fresh, until the older one goes stale', () => {
    const auth = human({
      authenticationTimeMs: now - 1000,
      secondFactorId: 'sf-1',
      secondFactorVerifiedAtMs: now - 60_000,
    });
    expect(evaluateAdminStepUpEvidence(auth, 'L2', now)).toEqual({
      missing: [],
      freshUntil: now - 60_000 + ADMIN_STEP_UP_EVIDENCE_WINDOW_MS,
    });
  });

  it.each([
    [
      'only the passkey is fresh',
      {
        authenticationTimeMs: now,
        secondFactorId: 'sf-1',
        secondFactorVerifiedAtMs: now - ADMIN_STEP_UP_EVIDENCE_WINDOW_MS,
      },
      ['second_factor'],
    ],
    [
      'only the second factor is fresh',
      {
        authenticationTimeMs: now - ADMIN_STEP_UP_EVIDENCE_WINDOW_MS,
        secondFactorId: 'sf-1',
        secondFactorVerifiedAtMs: now,
      },
      ['passkey'],
    ],
    [
      'a second-factor time without its factor',
      { authenticationTimeMs: now, secondFactorVerifiedAtMs: now },
      ['second_factor'],
    ],
  ])('does not meet L2 when %s', (_label, overrides, missing) => {
    expect(evaluateAdminStepUpEvidence(human(overrides), 'L2', now).missing).toEqual(missing);
  });

  it.each([
    ['both fresh', { secondFactorId: 'sf-1', secondFactorVerifiedAtMs: now - 60_000 }],
    ['no second factor', {}],
    [
      'a stale passkey',
      {
        authenticationTimeMs: now - ADMIN_STEP_UP_EVIDENCE_WINDOW_MS,
        secondFactorId: 'sf-1',
        secondFactorVerifiedAtMs: now,
      },
    ],
  ])('asks the same of the operator for L3 as for L2: %s', (_label, overrides) => {
    const auth = human({ authenticationTimeMs: now, ...overrides });
    expect(evaluateAdminStepUpEvidence(auth, 'L3', now)).toEqual(
      evaluateAdminStepUpEvidence(auth, 'L2', now)
    );
  });
});

describe('describeAdminStepUpFreshness', () => {
  const now = 10_000_000;

  it('reports until when each verified factor stays fresh', () => {
    expect(
      describeAdminStepUpFreshness(
        human({
          authenticationTimeMs: now - 1000,
          secondFactorId: 'factor-1',
          secondFactorVerifiedAtMs: now - 2000,
        }),
        now
      )
    ).toEqual({
      passkeyFreshUntil: now - 1000 + ADMIN_STEP_UP_EVIDENCE_WINDOW_MS,
      secondFactorFreshUntil: now - 2000 + ADMIN_STEP_UP_EVIDENCE_WINDOW_MS,
    });
  });

  it('reports null for a stale passkey, a session without MFA and a missing second factor', () => {
    expect(
      describeAdminStepUpFreshness(
        human({ authenticationTimeMs: now - ADMIN_STEP_UP_EVIDENCE_WINDOW_MS }),
        now
      )
    ).toEqual({ passkeyFreshUntil: null, secondFactorFreshUntil: null });
    expect(
      describeAdminStepUpFreshness(
        human({ mfaVerified: false, secondFactorVerifiedAtMs: now - 1000 }),
        now
      )
    ).toEqual({ passkeyFreshUntil: null, secondFactorFreshUntil: null });
  });
});

describe('requirements and receipts', () => {
  beforeEach(() => challenges.clear());

  it('issues one receipt for a requirement and uses it once', async () => {
    const { stepUpId } = await createAdminStepUpRequirement(env, binding());

    const issued = await issueAdminStepUpReceipt(env, { stepUpId, auth: human() });
    expect(issued.binding).toMatchObject(binding());
    expect(challenges.get(stepUpId)?.consumed).toBe(true);

    expect(issued.level).toBe('L1');
    await expect(consumeAdminStepUpReceipt(env, issued.receipt, binding())).resolves.toEqual(
      binding()
    );
    expect((await errorOf(consumeAdminStepUpReceipt(env, issued.receipt, binding()))).code).toBe(
      'step_up_required'
    );
  });

  it('issues a single receipt when two issuances race', async () => {
    const { stepUpId } = await createAdminStepUpRequirement(env, binding());

    const results = await Promise.allSettled([
      issueAdminStepUpReceipt(env, { stepUpId, auth: human() }),
      issueAdminStepUpReceipt(env, { stepUpId, auth: human() }),
    ]);

    expect(results.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect([...challenges.values()].filter((c) => c.type === 'admin_step_up_receipt')).toHaveLength(
      1
    );
  });

  it('keeps the requirement while evidence is missing', async () => {
    const { stepUpId } = await createAdminStepUpRequirement(env, binding());
    const stale = human({
      authenticationTimeMs: Date.now() - ADMIN_STEP_UP_EVIDENCE_WINDOW_MS - 1,
    });

    const error = await errorOf(issueAdminStepUpReceipt(env, { stepUpId, auth: stale }));
    expect(error.code).toBe('step_up_evidence_required');
    expect(error.missing).toEqual(['passkey']);
    expect(challenges.get(stepUpId)?.consumed).toBe(false);

    await expect(issueAdminStepUpReceipt(env, { stepUpId, auth: human() })).resolves.toMatchObject({
      binding: binding(),
    });
  });

  it('refuses L2 issuance without a verified second factor', async () => {
    const { stepUpId } = await createAdminStepUpRequirement(
      env,
      binding({ level: 'L2', operation: 'tenant.delete' })
    );

    const error = await errorOf(issueAdminStepUpReceipt(env, { stepUpId, auth: human() }));
    expect(error.missing).toEqual(['second_factor']);
  });

  describe('L2 with a verified second factor', () => {
    const l2 = binding({ level: 'L2', operation: 'tenant.delete' });
    const withFactor = () =>
      human({ secondFactorId: 'sf-1', secondFactorVerifiedAtMs: Date.now() - 1000 });

    it('issues the receipt while the factor is still active', async () => {
      const { stepUpId } = await createAdminStepUpRequirement(env, l2);
      const isSecondFactorActive = vi.fn(async () => true);

      const issued = await issueAdminStepUpReceipt(env, {
        stepUpId,
        auth: withFactor(),
        isSecondFactorActive,
      });

      expect(issued.binding).toMatchObject(l2);
      expect(isSecondFactorActive).toHaveBeenCalledWith('admin-1', 'sf-1', l2);
    });

    it.each([
      ['the factor was revoked', async () => false],
      ['nothing can check the factor', undefined],
    ])('refuses and keeps the requirement when %s', async (_label, isSecondFactorActive) => {
      const { stepUpId } = await createAdminStepUpRequirement(env, l2);

      const error = await errorOf(
        issueAdminStepUpReceipt(env, { stepUpId, auth: withFactor(), isSecondFactorActive })
      );

      expect(error.code).toBe('step_up_evidence_required');
      expect(error.missing).toEqual(['second_factor']);
      expect(challenges.get(stepUpId)?.consumed).toBe(false);
    });
  });

  describe('L3 with another admin’s approval', () => {
    const display = { client_name: 'Shop', enabled: true };
    const l3 = binding({ level: 'L3', operation: 'client.trust.activate' });
    const approval = {
      requestId: 'apr_1',
      approverId: 'admin-2',
      form: 'escalation' as const,
      method: 'admin_step_up_l2',
    };
    const withFactor = () =>
      human({ secondFactorId: 'sf-1', secondFactorVerifiedAtMs: Date.now() - 1000 });
    const isSecondFactorActive = async () => true;
    const receipts = () =>
      [...challenges.values()].filter((c) => c.type === 'admin_step_up_receipt');

    it('records the redeemed approval in the receipt and hands it back on use', async () => {
      const { stepUpId } = await createAdminStepUpRequirement(env, { ...l3, display });
      const redeemApproval = vi.fn(async () => {
        // Redeemed before the requirement is spent.
        expect(challenges.get(stepUpId)?.consumed).toBe(false);
        return approval;
      });

      const issued = await issueAdminStepUpReceipt(env, {
        stepUpId,
        auth: withFactor(),
        isSecondFactorActive,
        redeemApproval,
      });

      expect(redeemApproval).toHaveBeenCalledTimes(1);
      expect(redeemApproval).toHaveBeenCalledWith({ ...l3, display });
      expect(issued.level).toBe('L3');
      expect(issued.binding).toEqual({ ...l3, display, approval });
      // The gate knows neither the approval nor the display: they are not compared.
      await expect(consumeAdminStepUpReceipt(env, issued.receipt, l3)).resolves.toEqual({
        ...l3,
        display,
        approval,
      });
      expect((await errorOf(consumeAdminStepUpReceipt(env, issued.receipt, l3))).code).toBe(
        'step_up_required'
      );
    });

    it.each([
      ['nothing can redeem an approval', undefined],
      ['the operator is the approver', async () => ({ ...approval, approverId: 'admin-1' })],
      ['the approval names no request', async () => ({ ...approval, requestId: '' })],
      ['nothing was redeemed', async () => undefined as unknown as typeof approval],
    ])('issues nothing and keeps the requirement when %s', async (_label, redeemApproval) => {
      const { stepUpId } = await createAdminStepUpRequirement(env, l3);

      const error = await errorOf(
        issueAdminStepUpReceipt(env, {
          stepUpId,
          auth: withFactor(),
          isSecondFactorActive,
          redeemApproval,
        })
      );

      expect(error.code).toBe('step_up_approval_required');
      expect(challenges.get(stepUpId)?.consumed).toBe(false);
      expect(receipts()).toHaveLength(0);
    });

    it('passes on why an approval could not be redeemed, and keeps the requirement', async () => {
      const { stepUpId } = await createAdminStepUpRequirement(env, l3);

      const error = await errorOf(
        issueAdminStepUpReceipt(env, {
          stepUpId,
          auth: withFactor(),
          isSecondFactorActive,
          redeemApproval: async () => {
            throw new AdminStepUpError('step_up_approval_stale', 'Approver is not eligible');
          },
        })
      );

      expect(error.code).toBe('step_up_approval_stale');
      expect(challenges.get(stepUpId)?.consumed).toBe(false);
      expect(receipts()).toHaveLength(0);
    });

    it.each([
      ['the second factor is missing', () => human(), async () => true],
      ['the second factor was revoked', withFactor, async () => false],
      ['nothing can check the factor', withFactor, undefined],
    ])('does not spend the approval when %s', async (_label, auth, factorActive) => {
      const { stepUpId } = await createAdminStepUpRequirement(env, l3);
      const redeemApproval = vi.fn(async () => approval);

      const error = await errorOf(
        issueAdminStepUpReceipt(env, {
          stepUpId,
          auth: auth(),
          isSecondFactorActive: factorActive,
          redeemApproval,
        })
      );

      expect(error.code).toBe('step_up_evidence_required');
      expect(redeemApproval).not.toHaveBeenCalled();
      expect(challenges.get(stepUpId)?.consumed).toBe(false);
    });

    it('never asks for an approval below L3', async () => {
      const { stepUpId } = await createAdminStepUpRequirement(env, { ...l3, level: 'L2' });
      const redeemApproval = vi.fn(async () => approval);

      const issued = await issueAdminStepUpReceipt(env, {
        stepUpId,
        auth: withFactor(),
        isSecondFactorActive,
        redeemApproval,
      });

      expect(redeemApproval).not.toHaveBeenCalled();
      expect(issued.binding).toEqual({ ...l3, level: 'L2' });
    });

    it.each(
      (['L1', 'L2', 'L3'] as const).flatMap((issuedAt) =>
        (['L1', 'L2', 'L3'] as const)
          .filter((asked) => asked !== issuedAt)
          .map((asked) => [issuedAt, asked] as const)
      )
    )('does not take an %s receipt for %s, and spends it', async (issuedAt, asked) => {
      const { stepUpId } = await createAdminStepUpRequirement(env, { ...l3, level: issuedAt });
      const { receipt } = await issueAdminStepUpReceipt(env, {
        stepUpId,
        auth: withFactor(),
        isSecondFactorActive,
        redeemApproval: async () => approval,
      });

      expect(
        (await errorOf(consumeAdminStepUpReceipt(env, receipt, { ...l3, level: asked }))).code
      ).toBe('step_up_required');
      expect(challenges.get(receipt)?.consumed).toBe(true);
    });

    it('takes no approval from the requirement, nor an L3 receipt without one', async () => {
      const { stepUpId } = await createAdminStepUpRequirement(env, { ...l3, approval });
      expect(challenges.get(stepUpId)?.metadata).not.toHaveProperty('approval');

      const { receipt } = await issueAdminStepUpReceipt(env, {
        stepUpId,
        auth: withFactor(),
        isSecondFactorActive,
        redeemApproval: async () => approval,
      });
      delete challenges.get(receipt)?.metadata?.approval;
      expect((await errorOf(consumeAdminStepUpReceipt(env, receipt, l3))).code).toBe(
        'step_up_required'
      );
    });
  });

  describe('peekAdminStepUpRequirement', () => {
    it('reads the requirement and leaves it to be issued against', async () => {
      const { stepUpId } = await createAdminStepUpRequirement(env, binding());

      for (let read = 0; read < 2; read++) {
        await expect(peekAdminStepUpRequirement(env, { stepUpId, auth: human() })).resolves.toEqual(
          binding()
        );
      }
      expect(challenges.get(stepUpId)?.consumed).toBe(false);
      await expect(
        issueAdminStepUpReceipt(env, { stepUpId, auth: human() })
      ).resolves.toMatchObject({ binding: binding() });
      expect(
        (await errorOf(peekAdminStepUpRequirement(env, { stepUpId, auth: human() }))).code
      ).toBe('invalid_step_up');
    });

    it.each([
      ['another admin', { userId: 'admin-2' }],
      ['another session', { sessionId: 'sess-2' }],
      ['another home tenant', { sessionTenantId: 'tenant-b' }],
      ['an agent', { actorType: 'agent' as const }],
      ['a session without its tenant', { sessionTenantId: undefined }],
    ])('shows it to no one else: %s', async (_label, overrides) => {
      const { stepUpId } = await createAdminStepUpRequirement(env, binding());

      expect(
        (await errorOf(peekAdminStepUpRequirement(env, { stepUpId, auth: human(overrides) }))).code
      ).toBe('invalid_step_up');
    });

    it('refuses an expired requirement and a receipt id', async () => {
      const { stepUpId } = await createAdminStepUpRequirement(env, binding());
      const later = (challenges.get(stepUpId)?.expiresAt ?? 0) + 1;
      expect(
        (await errorOf(peekAdminStepUpRequirement(env, { stepUpId, auth: human(), now: later })))
          .code
      ).toBe('invalid_step_up');

      const { receipt } = await issueAdminStepUpReceipt(env, { stepUpId, auth: human() });
      expect(
        (await errorOf(peekAdminStepUpRequirement(env, { stepUpId: receipt, auth: human() }))).code
      ).toBe('invalid_step_up');
    });
  });

  it.each([
    ['another admin', { userId: 'admin-2' }],
    ['another session', { sessionId: 'sess-2' }],
    ['another home tenant', { sessionTenantId: 'tenant-b' }],
    [
      'a machine caller',
      { authMethod: 'machine_access_token' as const, actorType: 'machine' as const },
    ],
    ['an agent', { actorType: 'agent' as const }],
    ['a session without its tenant', { sessionTenantId: undefined }],
  ])('refuses issuance for %s', async (_label, overrides) => {
    const { stepUpId } = await createAdminStepUpRequirement(env, binding());

    const error = await errorOf(issueAdminStepUpReceipt(env, { stepUpId, auth: human(overrides) }));
    expect(error.code).toBe('invalid_step_up');
    expect(challenges.get(stepUpId)?.consumed).toBe(false);
  });

  it.each(['asr_short', 'asp_' + 'a'.repeat(43), 'nope'])(
    'refuses a malformed step-up id %s',
    async (stepUpId) => {
      expect((await errorOf(issueAdminStepUpReceipt(env, { stepUpId, auth: human() }))).code).toBe(
        'invalid_step_up'
      );
    }
  );

  it('caps the receipt at the end of the evidence window', async () => {
    const now = Date.now();
    const verifiedAt = now - ADMIN_STEP_UP_EVIDENCE_WINDOW_MS + 30_000;
    const { stepUpId } = await createAdminStepUpRequirement(env, binding(), now);

    const issued = await issueAdminStepUpReceipt(env, {
      stepUpId,
      auth: human({ authenticationTimeMs: verifiedAt }),
      now,
    });

    expect(issued.expiresAt).toBe(verifiedAt + ADMIN_STEP_UP_EVIDENCE_WINDOW_MS);
    expect(issued.expiresAt).toBeLessThan(now + ADMIN_STEP_UP_RECEIPT_TTL_SECONDS * 1000);
  });

  it.each([
    ['admin', { adminUserId: 'admin-2' }],
    ['session', { sessionId: 'sess-2' }],
    ['target tenant', { targetTenantId: 'tenant-b' }],
    ['level', { level: 'L2' as const }],
    ['operation', { operation: 'client.secret.rotate' as const }],
    ['operation hash', { operationHash: 'hash-2' }],
  ])('spends a receipt presented for another %s', async (_label, change) => {
    const { stepUpId } = await createAdminStepUpRequirement(env, binding());
    const { receipt } = await issueAdminStepUpReceipt(env, { stepUpId, auth: human() });

    const error = await errorOf(consumeAdminStepUpReceipt(env, receipt, binding(change)));
    expect(error.code).toBe('step_up_required');
    await expect(
      errorOf(consumeAdminStepUpReceipt(env, receipt, binding()))
    ).resolves.toBeDefined();
  });

  it('does not accept a requirement id as a receipt', async () => {
    const { stepUpId } = await createAdminStepUpRequirement(env, binding());

    expect((await errorOf(consumeAdminStepUpReceipt(env, stepUpId, binding()))).code).toBe(
      'step_up_required'
    );
  });
});
