import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  adapter: {
    queryOne: vi.fn(),
  },
  findActiveInvitationByToken: vi.fn(),
  hasRemainingInvitationUses: vi.fn(),
  invitationHasUsesLeft: vi.fn(),
  resolveEffectiveSettings: vi.fn(),
  store: {
    storeChallengeRpc: vi.fn(),
    getChallengeRpc: vi.fn(),
    consumeChallengeRpc: vi.fn(),
    deleteChallengeRpc: vi.fn(),
  },
  getChallengeStoreByChallengeId: vi.fn(),
  produceNotificationDelivery: vi.fn(),
  incrementRpc: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  readLiteMode: vi.fn(),
  verifyHumanVerification: vi.fn(),
  tenantFromContext: vi.fn(),
}));

vi.mock('../lite-mode', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lite-mode')>()),
  readLiteMode: mocks.readLiteMode,
}));
vi.mock('../human-verification', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../human-verification')>()),
  verifyHumanVerificationForAction: mocks.verifyHumanVerification,
}));

vi.mock('@authrim/ar-lib-core', async () => {
  const actual =
    await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
  return {
    ...actual,
    resolveOptionalCoreAdapterFromHono: vi.fn(() => mocks.adapter),
    resolveEffectiveSettings: mocks.resolveEffectiveSettings,
    resolveEmailSendLimit: vi.fn(async () => ({ windowSeconds: 900, maxRequests: 3 })),
    getChallengeStoreByChallengeId: mocks.getChallengeStoreByChallengeId,
    produceNotificationDelivery: mocks.produceNotificationDelivery,
    getLogger: vi.fn(() => ({
      module: () => ({ warn: mocks.warn, error: mocks.error }),
    })),
    getTenantIdFromContext: mocks.tenantFromContext,
  };
});

vi.mock('@authrim/ar-lib-core/services/invitation-auth-core', async () => {
  const actual = await vi.importActual<
    typeof import('@authrim/ar-lib-core/services/invitation-auth-core')
  >('@authrim/ar-lib-core/services/invitation-auth-core');
  return {
    ...actual,
    findActiveInvitationByToken: mocks.findActiveInvitationByToken,
    hasRemainingInvitationUses: mocks.hasRemainingInvitationUses,
    invitationHasUsesLeft: mocks.invitationHasUsesLeft,
  };
});

vi.mock('../utils/email-code-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/email-code-utils')>()),
  generateEmailCode: () => '123456',
}));

import {
  sendInvitationEmailCodeHandler,
  validateInvitationHandler,
  verifyInvitationEmailCodeHandler,
} from '../invitation-handlers';

const token = 'a'.repeat(32);
const invitation = {
  id: 'invitation-1',
  token,
  tenant_id: 'tenant-1',
  invited_email: 'Invited@Example.com',
  role_id: 'role-1',
  org_id: 'org-1',
  max_uses: 1,
  use_count: 0,
  expires_at: 2_000_000_000,
};

function createApp() {
  const app = new Hono();
  app.get('/validate', validateInvitationHandler);
  app.post('/email-verification/send', sendInvitationEmailCodeHandler);
  app.post('/email-verification/verify', verifyInvitationEmailCodeHandler);
  return app;
}

const env = {
  OTP_HMAC_SECRET: 'otp-test-secret',
  RATE_LIMITER: {
    idFromName: vi.fn(() => 'limiter'),
    get: vi.fn(() => ({ incrementRpc: mocks.incrementRpc })),
  },
};

function post(path: string, body: unknown) {
  return createApp().request(
    path,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    },
    env
  );
}

describe('public invitation handlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.findActiveInvitationByToken.mockResolvedValue(invitation);
    mocks.hasRemainingInvitationUses.mockReturnValue(true);
    mocks.invitationHasUsesLeft.mockResolvedValue(true);
    mocks.adapter.queryOne.mockResolvedValue({ id: 'tenant-1', name: 'Tenant One' });
    mocks.resolveEffectiveSettings.mockResolvedValue({});
    mocks.getChallengeStoreByChallengeId.mockResolvedValue(mocks.store);
    mocks.store.storeChallengeRpc.mockResolvedValue(undefined);
    mocks.store.consumeChallengeRpc.mockResolvedValue({});
    mocks.store.deleteChallengeRpc.mockResolvedValue(undefined);
    mocks.produceNotificationDelivery.mockResolvedValue({ delivery: 'delivered' });
    mocks.incrementRpc.mockResolvedValue({ allowed: true });
    mocks.readLiteMode.mockResolvedValue('off');
    mocks.verifyHumanVerification.mockResolvedValue(null);
    mocks.tenantFromContext.mockReturnValue('tenant-1');
  });

  describe('GET /validate', () => {
    it.each(['', 'too-short'])(
      'rejects a missing or undersized token without a database lookup',
      async (invalidToken) => {
        const suffix = invalidToken ? `?token=${invalidToken}` : '';
        const response = await createApp().request(`/validate${suffix}`, undefined, {});

        expect(response.status).toBe(400);
        expect(mocks.findActiveInvitationByToken).not.toHaveBeenCalled();
      }
    );

    it('returns tenant details for an active invitation', async () => {
      const response = await createApp().request(`/validate?token=${token}`, undefined, {});

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        valid: true,
        invitation_id: 'invitation-1',
        tenant_id: 'tenant-1',
        tenant_name: 'Tenant One',
        invited_email: 'Invited@Example.com',
        email_verification_required: true,
        expires_at: 2_000_000_000,
      });
      expect(mocks.findActiveInvitationByToken).toHaveBeenCalledWith(
        mocks.adapter,
        token,
        expect.any(Number)
      );
    });

    it.each([
      ['required', 'Invited@Example.com', true],
      ['optional', 'Invited@Example.com', true],
      ['required', null, false],
    ])(
      'says whether the invited email must be proved (policy %s, invited email %s)',
      async (policy, invitedEmail, required) => {
        mocks.findActiveInvitationByToken.mockResolvedValue({
          ...invitation,
          invited_email: invitedEmail,
        });
        mocks.resolveEffectiveSettings.mockResolvedValue({
          'authentication-methods.invitation.email_verification': policy,
        });

        const response = await createApp().request(`/validate?token=${token}`, undefined, env);

        expect(await response.json()).toMatchObject({ email_verification_required: required });
        expect(mocks.resolveEffectiveSettings).not.toHaveBeenCalled();
      }
    );

    it('does not disclose a missing invitation', async () => {
      mocks.findActiveInvitationByToken.mockResolvedValueOnce(null);

      const response = await createApp().request(`/validate?token=${token}`, undefined, {});

      expect(response.status).toBe(404);
      expect(mocks.adapter.queryOne).not.toHaveBeenCalled();
    });

    it('does not disclose an exhausted invitation', async () => {
      mocks.invitationHasUsesLeft.mockResolvedValueOnce(false);

      const response = await createApp().request(`/validate?token=${token}`, undefined, {});

      expect(response.status).toBe(404);
      expect(mocks.adapter.queryOne).not.toHaveBeenCalled();
    });

    it('hides an invitation whose tenant no longer exists', async () => {
      mocks.adapter.queryOne.mockResolvedValueOnce(null);

      const response = await createApp().request(`/validate?token=${token}`, undefined, {});

      expect(response.status).toBe(404);
      expect(mocks.warn).toHaveBeenCalledWith(
        'Invitation references non-existent tenant',
        expect.objectContaining({ tenant_id: 'tenant-1' })
      );
    });

    it('returns an internal error when the storage lookup fails', async () => {
      mocks.findActiveInvitationByToken.mockRejectedValueOnce(new Error('database unavailable'));

      const response = await createApp().request(`/validate?token=${token}`, undefined, {});

      expect(response.status).toBe(500);
      expect(mocks.error).toHaveBeenCalled();
    });
  });

  describe('POST /email-verification/send', () => {
    it('sends a code only to the email the invitation names', async () => {
      const response = await post('/email-verification/send', {
        token,
        email: 'attacker@example.com',
      });
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(200);
      expect(body).toMatchObject({
        verification_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
        expires_in: 600,
        masked_email: 'i***@example.com',
      });
      expect(mocks.store.storeChallengeRpc).toHaveBeenCalledWith(
        expect.objectContaining({
          id: `invitation_email_code:${body.verification_id}`,
          tenantId: 'tenant-1',
          type: 'invitation_email_code',
          email: 'invited@example.com',
          metadata: expect.objectContaining({ invitation_id: 'invitation-1' }),
        })
      );
      expect(mocks.produceNotificationDelivery).toHaveBeenCalledWith(
        env,
        expect.objectContaining({
          payload: expect.objectContaining({ to: 'invited@example.com' }),
        })
      );
      expect(mocks.incrementRpc).toHaveBeenCalledWith('invitation:invitation-1', {
        windowSeconds: 900,
        maxRequests: 3,
      });
    });

    it.each([
      ['an invitation that names no email', { ...invitation, invited_email: null }],
      ['an unknown invitation', null],
    ])('sends nothing for %s', async (_label, found) => {
      mocks.findActiveInvitationByToken.mockResolvedValue(found);

      const response = await post('/email-verification/send', { token });

      expect(response.status).toBe(404);
      expect(mocks.produceNotificationDelivery).not.toHaveBeenCalled();
    });

    it("sends a lite tenant's code only behind a sign-up's proof of work, for its own tenant", async () => {
      mocks.readLiteMode.mockResolvedValue('always');
      mocks.verifyHumanVerification.mockResolvedValue(new Response(null, { status: 403 }));
      expect((await post('/email-verification/send', { token })).status).toBe(403);
      expect(mocks.verifyHumanVerification).toHaveBeenCalledWith(
        expect.anything(),
        'signup',
        undefined
      );
      mocks.tenantFromContext.mockReturnValue('other-tenant');
      mocks.verifyHumanVerification.mockResolvedValue(null);
      expect((await post('/email-verification/send', { token })).status).not.toBe(200);
      expect(mocks.produceNotificationDelivery).not.toHaveBeenCalled();
      mocks.tenantFromContext.mockReturnValue('tenant-1');
      const response = await post('/email-verification/send', {
        token,
        human_verification_response: 'proof',
      });
      expect(response.status).toBe(200);
      expect(mocks.verifyHumanVerification).toHaveBeenLastCalledWith(
        expect.anything(),
        'signup',
        'proof'
      );
      expect(mocks.produceNotificationDelivery).toHaveBeenCalledTimes(1);
    });

    it('stops sending once the invitation reaches its send limit', async () => {
      mocks.incrementRpc.mockResolvedValue({ allowed: false, retryAfter: 60 });

      const response = await post('/email-verification/send', { token });

      expect(response.status).toBe(429);
      expect(mocks.store.storeChallengeRpc).not.toHaveBeenCalled();
      expect(mocks.produceNotificationDelivery).not.toHaveBeenCalled();
    });
  });

  describe('POST /email-verification/verify', () => {
    const verificationId = '11111111-2222-3333-4444-555555555555';

    async function storedCode(overrides: Record<string, unknown> = {}) {
      const { hashEmailCode } = await import('../utils/email-code-utils');
      const issuedAt = Date.now();
      return {
        tenantId: 'tenant-1',
        type: 'invitation_email_code',
        email: 'invited@example.com',
        challenge: await hashEmailCode(
          '123456',
          'invited@example.com',
          verificationId,
          issuedAt,
          'otp-test-secret'
        ),
        metadata: { invitation_id: 'invitation-1', issued_at: issuedAt },
        ...overrides,
      };
    }

    it("proves a lite tenant's invitation only for a request of its own tenant", async () => {
      mocks.readLiteMode.mockResolvedValue('always');
      mocks.store.getChallengeRpc.mockResolvedValue(await storedCode());
      const body = { token, verification_id: verificationId, code: '123456' };
      mocks.tenantFromContext.mockReturnValue('other-tenant');
      const refused = await post('/email-verification/verify', body);
      expect(refused.status).toBe(403);
      // Refused before any attempt is counted or the code read.
      expect(mocks.incrementRpc).not.toHaveBeenCalled();
      expect(mocks.store.getChallengeRpc).not.toHaveBeenCalled();
      // The invitation's own tenant: proved.
      mocks.tenantFromContext.mockReturnValue('tenant-1');
      const proved = await post('/email-verification/verify', body);
      expect(proved.status).toBe(200);
    });

    it('exchanges the right code for a proof bound to the invitation and its email', async () => {
      mocks.store.getChallengeRpc.mockResolvedValue(await storedCode());

      const response = await post('/email-verification/verify', {
        token,
        verification_id: verificationId,
        code: '123456',
      });
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(200);
      expect(body.invitation_email_proof).toMatch(/^[A-Za-z0-9_-]{43}$/);
      expect(mocks.store.consumeChallengeRpc).toHaveBeenCalledWith({
        id: `invitation_email_code:${verificationId}`,
        tenantId: 'tenant-1',
        type: 'invitation_email_code',
      });
      expect(mocks.store.storeChallengeRpc).toHaveBeenCalledWith(
        expect.objectContaining({
          id: `invitation_email_proof:${body.invitation_email_proof}`,
          tenantId: 'tenant-1',
          type: 'invitation_email_proof',
          email: 'invited@example.com',
          ttl: 900,
          metadata: { invitation_id: 'invitation-1' },
        })
      );
    });

    it.each([
      ['a wrong code', {}, '654321'],
      ['a code of another invitation', { metadata: { invitation_id: 'other' } }, '123456'],
      ["another tenant's code", { tenantId: 'tenant-2' }, '123456'],
      ['another kind of challenge', { type: 'direct_email_code' }, '123456'],
    ])('issues no proof for %s', async (_label, overrides, code) => {
      const stored = await storedCode();
      mocks.store.getChallengeRpc.mockResolvedValue({
        ...stored,
        ...overrides,
        metadata: { ...stored.metadata, ...(overrides as { metadata?: object }).metadata },
      });

      const response = await post('/email-verification/verify', {
        token,
        verification_id: verificationId,
        code,
      });

      expect(response.status).toBe(400);
      expect(mocks.store.consumeChallengeRpc).not.toHaveBeenCalled();
      expect(mocks.store.storeChallengeRpc).not.toHaveBeenCalled();
    });

    it('ends the code after five wrong attempts', async () => {
      mocks.incrementRpc.mockResolvedValue({ allowed: false, retryAfter: 600 });

      const response = await post('/email-verification/verify', {
        token,
        verification_id: verificationId,
        code: '123456',
      });

      expect(response.status).toBe(429);
      expect(mocks.incrementRpc).toHaveBeenCalledWith(`verify:${verificationId}`, {
        windowSeconds: 600,
        maxRequests: 5,
      });
      expect(mocks.store.deleteChallengeRpc).toHaveBeenCalledWith(
        `invitation_email_code:${verificationId}`
      );
      expect(mocks.store.storeChallengeRpc).not.toHaveBeenCalled();
    });

    it.each([
      [{ token, verification_id: 'not-a-uuid', code: '123456' }],
      [{ token, verification_id: verificationId, code: '12345' }],
    ])('rejects a malformed request %j', async (body) => {
      const response = await post('/email-verification/verify', body);

      expect(response.status).toBe(400);
      expect(mocks.findActiveInvitationByToken).not.toHaveBeenCalled();
    });
  });

  describe('on a runtime whose hosts each serve one tenant', () => {
    const verificationId = '11111111-2222-3333-4444-555555555555';
    const check = vi.fn();
    const hostTenantEnv = {
      OTP_HMAC_SECRET: 'otp-test-secret',
      RUNTIME_DATA_PORTS: { invitationTenant: 'host_tenant' },
      AUTH_RUNTIME_PORTS: { rateLimit: { check } },
    };
    const calls = (runtime: object): Promise<Response>[] => {
      const request = async (path: string, init?: RequestInit) =>
        createApp().request(path, init, runtime);
      return [
        request(`/validate?token=${token}`),
        ...['send', 'verify'].map((step) =>
          request(`/email-verification/${step}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ token, verification_id: verificationId, code: '123456' }),
          })
        ),
      ];
    };
    /** The answer without what differs per request. */
    const answer = async (response: Response) => {
      const body = await response.json<Record<string, unknown>>();
      return { status: response.status, error: body.error, code: body.error_code };
    };

    beforeEach(() => {
      check.mockResolvedValue({ allowed: true, resetAt: Date.now() / 1000 + 900 });
    });

    it("answers another tenant's token exactly as an unknown one, and sends and counts nothing", async () => {
      mocks.findActiveInvitationByToken.mockResolvedValue(null);
      const unknown = await Promise.all((await Promise.all(calls(hostTenantEnv))).map(answer));
      mocks.findActiveInvitationByToken.mockResolvedValue(invitation);
      mocks.tenantFromContext.mockReturnValue('other-tenant');
      const foreign = await Promise.all((await Promise.all(calls(hostTenantEnv))).map(answer));
      expect(foreign).toEqual(unknown);
      expect(foreign.map((item) => item.status)).toEqual([404, 404, 404]);
      expect(check).not.toHaveBeenCalled();
      expect(mocks.adapter.queryOne).not.toHaveBeenCalled();
      expect(mocks.produceNotificationDelivery).not.toHaveBeenCalled();
    });

    it('still answers for another tenant where the tenant directory resolves the link', async () => {
      mocks.tenantFromContext.mockReturnValue('other-tenant');
      const response = await createApp().request(`/validate?token=${token}`, undefined, env);
      expect(response.status).toBe(200);
    });

    it('counts sends and attempts through the rate limit port, and says when to retry', async () => {
      const [validated, sent] = await Promise.all(calls(hostTenantEnv));
      expect([validated.status, sent.status]).toEqual([200, 200]);
      expect(check).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        key: expect.stringMatching(/invitation-email-code.*:invitation:invitation-1$/u) as string,
        windowSeconds: 900,
        maxRequests: 3,
      });
      expect(check).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        key: expect.stringMatching(
          new RegExp(`invitation-email-verify.*:verify:${verificationId}$`, 'u')
        ) as string,
        windowSeconds: 600,
        maxRequests: 5,
      });
      expect(mocks.incrementRpc).not.toHaveBeenCalled();

      vi.clearAllMocks();
      check.mockResolvedValue({ allowed: false, resetAt: Date.now() / 1000 + 30 });
      const [, refusedSend, refusedVerify] = await Promise.all(calls(hostTenantEnv));
      expect([refusedSend.status, refusedVerify.status]).toEqual([429, 429]);
      expect(mocks.produceNotificationDelivery).not.toHaveBeenCalled();
      // The code ends with its last attempt.
      expect(mocks.store.deleteChallengeRpc).toHaveBeenCalledWith(
        `invitation_email_code:${verificationId}`
      );
    });
  });
});
