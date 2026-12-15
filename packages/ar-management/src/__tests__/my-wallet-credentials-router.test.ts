import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';

const mocks = vi.hoisted(() => ({
  queryOne: vi.fn(),
  evaluate: vi.fn(),
  writeAdminAuditLog: vi.fn(),
  createOffer: vi.fn(),
  getStatus: vi.fn(),
  issuer: vi.fn(),
  getAuth: vi.fn(),
  coreQuery: vi.fn(),
  coreQueryOne: vi.fn(),
  transition: vi.fn(),
  findKeyring: vi.fn(async (): Promise<unknown> => null),
  listActive: vi.fn(async (): Promise<unknown[]> => []),
  revokeFactor: vi.fn(async (): Promise<unknown> => ({ revoked: true })),
  revokeKeyring: vi.fn(async () => true),
  stepUp: vi.fn(async (_c: unknown, _descriptor: unknown): Promise<Response | null> => null),
  allowlist: vi.fn(),
  refusalLog: vi.fn(),
  refusalStart: vi.fn(),
  refusalClear: vi.fn(),
}));

vi.mock('../admin-step-up-gate', () => ({ requireAdminStepUp: mocks.stepUp }));

vi.mock('../admin-shared', () => ({ writeAdminAuditLog: mocks.writeAdminAuditLog }));
vi.mock('../request-issuer', () => ({
  getCanonicalTenantBaseUrlAsync: (...args: unknown[]) => mocks.issuer(...args) as Promise<string>,
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  const pass = async (_c: unknown, next: () => Promise<void>) => next();
  return {
    ...actual,
    adminAuthMiddleware:
      () =>
      async (c: { set: (key: string, value: unknown) => void }, next: () => Promise<void>) => {
        c.set('adminAuth', mocks.getAuth());
        c.set('tenantId', 'tenant-1');
        await next();
      },
    getTenantIdFromContext: (c: { get: (key: string) => unknown }) => c.get('tenantId'),
    resolveTenantMetadataContext: vi.fn(async (_env: unknown, tenantId: string) => ({ tenantId })),
    getRateLimitProfileAsync: vi.fn(async () => ({})),
    rateLimitMiddleware: () => pass,
    requiredIdempotencyMiddleware: () => pass,
    requireDedicatedAdminDatabaseAdapter: vi.fn(() => ({ queryOne: mocks.queryOne })),
    evaluateAdminCredentialEligibility: mocks.evaluate,
    loadWalletAllowlist: mocks.allowlist,
    loadWalletRefusalLog: mocks.refusalLog,
    startWalletRefusalCapture: mocks.refusalStart,
    clearWalletRefusalLog: mocks.refusalClear,
    createAuthContextFromHono: () => ({
      coreAdapter: { query: mocks.coreQuery, queryOne: mocks.coreQueryOne },
    }),
    transitionCredentialStatus: mocks.transition,
    AdminSecondFactorRepository: class {
      findActiveKeyringFactor = mocks.findKeyring;
      listActiveByUser = mocks.listActive;
      revoke = mocks.revokeFactor;
      revokeKeyringHolderKey = mocks.revokeKeyring;
    },
  };
});

import { myWalletCredentialsRouter } from '../routes/admin-management/my-wallet-credentials';

const OFFER = {
  offerId: 'offer-1',
  credentialOfferUri: 'https://idp.example.test/vci/offers/ref',
  credentialOffer: 'openid-credential-offer://?credential_offer_uri=https%3A%2F%2Fx',
  expiresAt: 1_900_000_000_000,
  transactionCode: '123456',
};

function freshAuth(overrides: Record<string, unknown> = {}) {
  return {
    userId: 'admin-1',
    sessionId: 'session-1',
    authMethod: 'session',
    mfaVerified: true,
    authenticationTimeMs: Date.now() - 1000,
    tenantId: 'tenant-1',
    ...overrides,
  };
}

function createApp(env: Partial<Env> = {}) {
  const app = new Hono<{ Bindings: Env }>();
  app.route('/api/admin/me/wallet-credentials', myWalletCredentialsRouter);
  const fullEnv = {
    DB_ADMIN: {},
    VC_ISSUER: {
      createAdminCredentialOffer: mocks.createOffer,
      getAdminCredentialOfferStatus: mocks.getStatus,
    },
    ...env,
  } as unknown as Env;
  return {
    post: () => app.request('/api/admin/me/wallet-credentials/offers', { method: 'POST' }, fullEnv),
    get: (id = 'offer-1') =>
      app.request(`/api/admin/me/wallet-credentials/offers/${id}`, {}, fullEnv),
    haip: () =>
      app.request('/api/admin/me/wallet-credentials/haip-offer', { method: 'POST' }, fullEnv),
    list: () => app.request('/api/admin/me/wallet-credentials', {}, fullEnv),
    refusals: (method = 'GET', suffix = '') =>
      app.request(`/api/admin/me/wallet-credentials/refusals${suffix}`, { method }, fullEnv),
    revoke: (id = 'cred-1') =>
      app.request(`/api/admin/me/wallet-credentials/${id}/revoke`, { method: 'POST' }, fullEnv),
  };
}

describe('my wallet credential offers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAuth.mockReturnValue(freshAuth());
    mocks.queryOne.mockImplementation(async (sql: string) =>
      sql.includes('FROM admin_sessions')
        ? { tenant_id: 'tenant-1', derived_target_tenant_id: null }
        : { tenant_id: 'tenant-1' }
    );
    mocks.evaluate.mockResolvedValue({ eligible: true, email: 'a@example.com', name: 'A' });
    mocks.issuer.mockResolvedValue('https://idp.example.test/some/path');
    mocks.createOffer.mockResolvedValue(OFFER);
    mocks.getStatus.mockResolvedValue({ offerId: 'offer-1', state: 'pending', expiresAt: 5 });
  });

  describe('refused wallets (/refusals)', () => {
    const EMPTY = { version: 1, captureUntil: 0, items: [] };
    beforeEach(() => {
      mocks.refusalLog.mockResolvedValue(EMPTY);
      mocks.refusalStart.mockResolvedValue({ ...EMPTY, captureUntil: Date.now() + 60_000 });
      mocks.refusalClear.mockResolvedValue(undefined);
    });

    it('reads, opens and clears the record of the verified home tenant', async () => {
      mocks.getAuth.mockReturnValue(freshAuth({ permissions: ['admin:settings:write'] }));
      const read = await createApp().refusals();
      expect(read.status).toBe(200);
      expect(mocks.refusalLog.mock.calls[0][1]).toBe('tenant-1');
      expect(await read.json()).toMatchObject({ can_manage: true, capturing: false, items: [] });

      const started = await createApp().refusals('POST', '/capture');
      expect(started.status).toBe(200);
      expect(mocks.refusalStart.mock.calls[0][1]).toBe('tenant-1');
      expect(await started.json()).toMatchObject({ capturing: true });

      expect((await createApp().refusals('DELETE')).status).toBe(200);
      expect(mocks.refusalClear.mock.calls[0][1]).toBe('tenant-1');
    });

    it('tells a caller without the write permission that it cannot manage the record', async () => {
      mocks.getAuth.mockReturnValue(freshAuth({ permissions: ['admin:settings:read'] }));
      expect(await (await createApp().refusals()).json()).toMatchObject({ can_manage: false });
    });

    it('serves no record on a session that is not the home tenant, or to a machine', async () => {
      mocks.queryOne.mockImplementation(async (sql: string) =>
        sql.includes('FROM admin_sessions')
          ? { tenant_id: 'tenant-1', derived_target_tenant_id: 'tenant-2' }
          : { tenant_id: 'tenant-1' }
      );
      for (const [method, suffix] of [
        ['GET', ''],
        ['POST', '/capture'],
        ['DELETE', ''],
      ]) {
        expect((await createApp().refusals(method, suffix)).status, method).toBe(403);
      }
      mocks.getAuth.mockReturnValue(freshAuth({ authMethod: 'bearer' }));
      expect((await createApp().refusals()).status).toBe(403);
      expect(mocks.refusalLog).not.toHaveBeenCalled();
      expect(mocks.refusalStart).not.toHaveBeenCalled();
      expect(mocks.refusalClear).not.toHaveBeenCalled();
    });
  });

  describe('POST /haip-offer', () => {
    const wallet = (overrides: Record<string, unknown> = {}) => ({
      version: 1,
      updatedAt: 1,
      revision: 1,
      entries: [
        {
          clientId: 'keyring-wallet',
          label: 'Keyring',
          enabled: true,
          attestationRoots: [],
          keyAttestationRoots: [{ certificate: 'x', sha256: 'a'.repeat(64) }],
          redirectUris: ['https://wallet.example.com/cb'],
          ...overrides,
        },
      ],
    });

    it('offers the authorization code grant at the tenant OP on haip-vci, with an audit without the offer', async () => {
      mocks.allowlist.mockResolvedValue(wallet());
      const response = await createApp().haip();
      expect(response.status).toBe(201);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      const body = await response.json<{
        credentialOffer: string;
        credentialOfferObject: Record<string, unknown>;
      }>();
      expect(body.credentialOffer.startsWith('haip-vci://?credential_offer=')).toBe(true);
      expect(body.credentialOfferObject).toEqual({
        credential_issuer: 'https://idp.example.test',
        credential_configuration_ids: ['AuthrimAdminCredential'],
        grants: {
          authorization_code: { authorization_server: 'https://idp.example.test' },
        },
      });
      expect(mocks.createOffer).not.toHaveBeenCalled();
      const audit = JSON.stringify(mocks.writeAdminAuditLog.mock.calls[0][1]);
      expect(audit).toContain('admin_wallet_credential.haip_offer_created');
      expect(audit).not.toContain('haip-vci');
    });

    it('refuses without a HAIP wallet, for a non-administrator, without fresh authentication and when the list is unreadable', async () => {
      mocks.allowlist.mockResolvedValue(wallet({ keyAttestationRoots: [] }));
      expect((await createApp().haip()).status).toBe(409);
      mocks.allowlist.mockResolvedValue(wallet({ enabled: false }));
      expect((await createApp().haip()).status).toBe(409);
      mocks.allowlist.mockRejectedValue(new Error('corrupt'));
      expect((await createApp().haip()).status).toBe(503);
      mocks.allowlist.mockResolvedValue(wallet());
      mocks.evaluate.mockResolvedValue({ eligible: false });
      expect((await createApp().haip()).status).toBe(403);
      mocks.evaluate.mockResolvedValue({ eligible: true, email: 'a@example.com', name: 'A' });
      mocks.getAuth.mockReturnValue(freshAuth({ authenticationTimeMs: Date.now() - 3600_000 }));
      expect((await createApp().haip()).status).toBe(403);
    });
  });

  describe('POST /offers', () => {
    it('creates an offer for the caller with no-store and an audit without secrets', async () => {
      const response = await createApp().post();

      expect(response.status).toBe(201);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({
        offerId: 'offer-1',
        credentialOffer: OFFER.credentialOffer,
        transactionCode: '123456',
        expiresAt: OFFER.expiresAt,
      });
      expect(mocks.createOffer).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        adminUserId: 'admin-1',
        credentialIssuer: 'https://idp.example.test',
      });
      expect(mocks.writeAdminAuditLog).toHaveBeenCalledTimes(1);
      const audit = JSON.stringify(mocks.writeAdminAuditLog.mock.calls[0][1]);
      expect(audit).toContain('admin_wallet_credential.offer_created');
      expect(audit).toContain('offer-1');
      expect(audit).not.toContain('123456');
      expect(audit).not.toContain('credential_offer_uri');
    });

    it('names the active Keyring factors in the offer link so Keyring renews with that key', async () => {
      const JKT = 'NzbLsXh8uDCcd-6MNwXF4W_7noWXFZAfHkxZsRGC9Xs';
      mocks.listActive.mockResolvedValueOnce([
        { id: 'kf-1', kind: 'keyring_holder_key', holder_jkt: JKT },
        { id: 'sf-1', kind: 'webauthn_credential', holder_jkt: null },
      ]);
      const response = await createApp().post();
      const body = await response.json<{ credentialOffer: string }>();
      expect(body.credentialOffer).toBe(`${OFFER.credentialOffer}&authrim_renew_holder_jkt=${JKT}`);
      // The hint is not logged either.
      expect(JSON.stringify(mocks.writeAdminAuditLog.mock.calls)).not.toContain(JKT);
    });

    it.each([
      ['not MFA verified', { mfaVerified: false }],
      ['authenticated too long ago', { authenticationTimeMs: Date.now() - 6 * 60 * 1000 }],
      ['an agent principal', { actorType: 'agent' }],
      ['a bearer principal', { authMethod: 'bearer' }],
    ])('requires fresh authentication when %s', async (_name, overrides) => {
      mocks.getAuth.mockReturnValue(freshAuth(overrides));
      const response = await createApp().post();

      expect(response.status).toBe(403);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ error: 'wallet_credential_fresh_auth_required' });
      expect(mocks.createOffer).not.toHaveBeenCalled();
    });

    it('refuses a session switched to another tenant', async () => {
      mocks.queryOne.mockImplementation(async (sql: string) =>
        sql.includes('FROM admin_sessions')
          ? { tenant_id: 'tenant-1', derived_target_tenant_id: 'tenant-2' }
          : { tenant_id: 'tenant-1' }
      );
      const response = await createApp().post();

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'wallet_credential_home_session_required' });
      expect(mocks.createOffer).not.toHaveBeenCalled();
    });

    it.each([
      ['session of another tenant', 'tenant-9', 'tenant-1'],
      ['admin homed in another tenant', 'tenant-1', 'tenant-9'],
    ])('refuses a %s', async (_name, sessionTenant, homeTenant) => {
      mocks.queryOne.mockImplementation(async (sql: string) =>
        sql.includes('FROM admin_sessions')
          ? { tenant_id: sessionTenant, derived_target_tenant_id: null }
          : { tenant_id: homeTenant }
      );
      const response = await createApp().post();

      expect(response.status).toBe(403);
      expect(mocks.createOffer).not.toHaveBeenCalled();
    });

    it('refuses an expired or missing session row', async () => {
      mocks.queryOne.mockResolvedValue(null);
      const response = await createApp().post();

      expect(response.status).toBe(403);
      expect(mocks.createOffer).not.toHaveBeenCalled();
    });

    it('refuses an ineligible admin', async () => {
      mocks.evaluate.mockResolvedValue({ eligible: false });
      const response = await createApp().post();

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'wallet_credential_not_eligible' });
      expect(mocks.createOffer).not.toHaveBeenCalled();
    });

    it('answers 503 without the credential issuer binding', async () => {
      const response = await createApp({ VC_ISSUER: undefined }).post();

      expect(response.status).toBe(503);
    });

    it('answers 503 for a non-https issuer', async () => {
      mocks.issuer.mockResolvedValue('http://idp.example.test');
      const response = await createApp().post();

      expect(response.status).toBe(503);
      expect(mocks.createOffer).not.toHaveBeenCalled();
    });
  });

  describe('GET /offers/:offerId', () => {
    it('returns the progress of the caller offer without requiring fresh authentication', async () => {
      mocks.getAuth.mockReturnValue(freshAuth({ mfaVerified: false, authenticationTimeMs: 1 }));
      const response = await createApp().get();

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      expect(await response.json()).toEqual({ offerId: 'offer-1', state: 'pending', expiresAt: 5 });
      expect(mocks.getStatus).toHaveBeenCalledWith({
        tenantId: 'tenant-1',
        adminUserId: 'admin-1',
        offerId: 'offer-1',
      });
    });

    it('answers 404 for an offer of another admin', async () => {
      mocks.getStatus.mockResolvedValue(null);
      const response = await createApp().get('offer-of-someone-else');

      expect(response.status).toBe(404);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
    });

    it('answers 404 for a malformed offer id without calling ar-vc', async () => {
      const response = await createApp().get('bad%20id');

      expect(response.status).toBe(404);
      expect(mocks.getStatus).not.toHaveBeenCalled();
    });

    it('refuses a derived session', async () => {
      mocks.queryOne.mockImplementation(async (sql: string) =>
        sql.includes('FROM admin_sessions')
          ? { tenant_id: 'tenant-1', derived_target_tenant_id: 'tenant-2' }
          : { tenant_id: 'tenant-1' }
      );
      const response = await createApp().get();

      expect(response.status).toBe(403);
      expect(mocks.getStatus).not.toHaveBeenCalled();
    });

    it('refuses a non-session principal', async () => {
      mocks.getAuth.mockReturnValue(freshAuth({ authMethod: 'bearer' }));
      const response = await createApp().get();

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'wallet_credential_session_required' });
    });
  });

  describe('GET / (own credentials)', () => {
    // RFC 7638 appendix-style key: thumbprint computed independently below.
    const JWK = {
      kty: 'EC',
      crv: 'P-256',
      x: 'f83OJ3D2xF1Bg8vub9tLe1gHMzV76e8Tus9uPHvRVEU',
      y: 'x_FEzRu9m36HLN_tue659LNpXW6pCyStikYjKIWI5a0',
    };

    it('lists the caller credentials newest first with the key thumbprint', async () => {
      mocks.coreQuery.mockResolvedValue([
        {
          public_id: 'cred-2',
          status: 'active',
          holder_binding: JSON.stringify({ ...JWK, d: 'must-not-matter', use: 'sig' }),
          created_at: 2_000,
          expires_at: 1_900_000_000,
        },
        {
          public_id: 'cred-1',
          status: 'revoked',
          holder_binding: null,
          created_at: 1_000,
          expires_at: null,
        },
      ]);
      const response = await createApp().list();

      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      const body = await response.json<{ items: Array<Record<string, unknown>> }>();
      const expected = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(`{"crv":"P-256","kty":"EC","x":"${JWK.x}","y":"${JWK.y}"}`)
      );
      const expectedThumbprint = btoa(String.fromCharCode(...new Uint8Array(expected)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      expect(body.items[0]).toEqual({
        id: 'cred-2',
        status: 'active',
        issuedAt: 2_000,
        expiresAt: 1_900_000_000_000,
        holderKeyThumbprint: expectedThumbprint,
        secondFactor: false,
      });
      expect(body.items[1]).toEqual({
        id: 'cred-1',
        status: 'revoked',
        issuedAt: 1_000,
        expiresAt: null,
        secondFactor: false,
      });
      const [sql, params] = mocks.coreQuery.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain('ORDER BY created_at DESC');
      expect(sql).toContain('LIMIT 50');
      expect(sql).not.toContain("'pending'");
      expect(params).toEqual(['tenant-1', 'admin-1', 'https://authrim.com/credentials/admin/v1']);
    });

    it('marks the credential whose key is an active second factor', async () => {
      const expected = await crypto.subtle.digest(
        'SHA-256',
        new TextEncoder().encode(`{"crv":"P-256","kty":"EC","x":"${JWK.x}","y":"${JWK.y}"}`)
      );
      const thumbprint = btoa(String.fromCharCode(...new Uint8Array(expected)))
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
      mocks.listActive.mockResolvedValueOnce([{ id: 'kf-1', holder_jkt: thumbprint }]);
      mocks.coreQuery.mockResolvedValue([
        {
          public_id: 'cred-2',
          status: 'active',
          holder_binding: JSON.stringify(JWK),
          created_at: 2_000,
          expires_at: null,
        },
      ]);
      const body = await (
        await createApp().list()
      ).json<{
        items: Array<Record<string, unknown>>;
      }>();
      expect(body.items[0]).toMatchObject({ id: 'cred-2', secondFactor: true });
    });

    it('omits the thumbprint for a malformed stored key', async () => {
      mocks.coreQuery.mockResolvedValue([
        {
          public_id: 'c',
          status: 'active',
          holder_binding: '{not json',
          created_at: 1,
          expires_at: null,
        },
      ]);
      const body = await (
        await createApp().list()
      ).json<{
        items: Array<Record<string, unknown>>;
      }>();
      expect(body.items[0]).not.toHaveProperty('holderKeyThumbprint');
    });

    it('does not require fresh authentication but does require a home session', async () => {
      mocks.coreQuery.mockResolvedValue([]);
      mocks.getAuth.mockReturnValue(freshAuth({ mfaVerified: false, authenticationTimeMs: 1 }));
      expect((await createApp().list()).status).toBe(200);

      mocks.getAuth.mockReturnValue(freshAuth({ authMethod: 'bearer' }));
      expect((await createApp().list()).status).toBe(403);
    });
  });

  describe('POST /:credentialId/revoke', () => {
    beforeEach(() => {
      mocks.coreQueryOne.mockResolvedValue({ public_id: 'cred-1' });
      mocks.transition.mockResolvedValue({ outcome: 'changed', previous: 'active' });
      mocks.findKeyring.mockResolvedValue(null);
      mocks.listActive.mockResolvedValue([]);
      mocks.coreQuery.mockResolvedValue([]);
    });

    it('revokes the caller own credential and audits the id only', async () => {
      const response = await createApp().revoke();

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: 'cred-1', status: 'revoked' });
      expect(mocks.coreQueryOne.mock.calls[0][1]).toEqual([
        'tenant-1',
        'cred-1',
        'admin-1',
        'https://authrim.com/credentials/admin/v1',
      ]);
      expect(mocks.transition).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({
          tenantId: 'tenant-1',
          credentialId: 'cred-1',
          from: ['pending', 'active', 'suspended'],
          to: 'revoked',
        })
      );
      const audit = JSON.stringify(mocks.writeAdminAuditLog.mock.calls[0][1]);
      expect(audit).toContain('admin_wallet_credential.revoked');
      expect(audit).toContain('cred-1');
    });

    it('asks for an admin_credential.revoke step-up bound to the admin and the credential', async () => {
      await createApp().revoke();
      expect(mocks.stepUp).toHaveBeenCalledTimes(1);
      expect(mocks.stepUp.mock.calls[0][1]).toEqual({
        operation: 'admin_credential.revoke',
        targetTenantId: 'tenant-1',
        targetIds: ['admin-1', 'cred-1'],
        params: { scope: 'own_wallet_credential' },
      });
    });

    it('revokes nothing when the step-up refuses the request', async () => {
      mocks.stepUp.mockResolvedValueOnce(
        new Response(JSON.stringify({ error: 'step_up_required' }), { status: 403 })
      );
      const response = await createApp().revoke();
      expect(response.status).toBe(403);
      expect(mocks.transition).not.toHaveBeenCalled();
      expect(mocks.writeAdminAuditLog).not.toHaveBeenCalled();
    });

    it('does not spend a receipt on another admin credential', async () => {
      mocks.coreQueryOne.mockResolvedValue(null);
      await createApp().revoke('cred-of-someone-else');
      expect(mocks.stepUp).not.toHaveBeenCalled();
    });

    describe('a credential registered as a Keyring second factor', () => {
      const HOLDER = { kty: 'EC', crv: 'P-256', x: 'eA', y: 'eQ' };
      beforeEach(() => {
        mocks.coreQueryOne.mockImplementation(async (sql: string) =>
          sql.includes('holder_binding')
            ? { holder_binding: JSON.stringify(HOLDER) }
            : { public_id: 'cred-1' }
        );
        mocks.findKeyring.mockResolvedValue({ id: 'kf-1' });
        mocks.coreQuery.mockResolvedValue([{ holder_binding: JSON.stringify(HOLDER) }]);
      });

      it('refuses when it is the only second factor, before any receipt is spent', async () => {
        mocks.listActive.mockResolvedValue([{ id: 'kf-1' }]);
        const response = await createApp().revoke();
        expect(response.status).toBe(409);
        expect(await response.json()).toMatchObject({ error: 'second_factor_minimum' });
        expect(mocks.stepUp).not.toHaveBeenCalled();
        expect(mocks.transition).not.toHaveBeenCalled();
      });

      it('asks for the second-factor removal step-up too and removes the factor first', async () => {
        mocks.listActive.mockResolvedValue([{ id: 'kf-1' }, { id: 'sf-1' }]);
        const response = await createApp().revoke();
        expect(response.status).toBe(200);
        expect(mocks.stepUp.mock.calls[0][1]).toMatchObject({
          operation: 'admin_credential.revoke',
          alsoCovers: ['admin.second_factor.remove'],
        });
        expect(mocks.revokeFactor).toHaveBeenCalledWith('admin-1', 'kf-1');
        expect(mocks.revokeFactor.mock.invocationCallOrder[0]).toBeLessThan(
          mocks.transition.mock.invocationCallOrder[0]
        );
      });

      it('reports a retry when what the revocation left could not be finished', async () => {
        mocks.listActive.mockResolvedValue([{ id: 'kf-1' }, { id: 'sf-1' }]);
        mocks.revokeKeyring.mockRejectedValueOnce(new Error('admin db down'));
        const response = await createApp().revoke();
        expect(response.status).toBe(503);
        expect(response.headers.get('Retry-After')).toBe('1');
      });
    });

    it('never touches the factor of another revoked credential (a failed renewal keeps the key)', async () => {
      // An issuance abandoned while renewing with a registered key is left revoked with that key;
      // revoking an unrelated credential must not take that factor.
      const REGISTERED = { kty: 'EC', crv: 'P-256', x: 'eA', y: 'eQ' };
      mocks.coreQuery.mockResolvedValue([{ holder_binding: JSON.stringify(REGISTERED) }]);
      mocks.coreQueryOne.mockImplementation(async (sql: string) =>
        sql.includes('holder_binding') ? { holder_binding: null } : { public_id: 'cred-1' }
      );
      const response = await createApp().revoke();
      expect(response.status).toBe(200);
      expect(mocks.revokeKeyring).not.toHaveBeenCalled();
      expect(mocks.revokeFactor).not.toHaveBeenCalled();
    });

    it('covers removing a second factor for any credential with a holder key', async () => {
      const HOLDER = { kty: 'EC', crv: 'P-256', x: 'eA', y: 'eQ' };
      mocks.coreQueryOne.mockImplementation(async (sql: string) =>
        sql.includes('holder_binding')
          ? { holder_binding: JSON.stringify(HOLDER) }
          : { public_id: 'cred-1' }
      );
      // Not a factor when the request starts; one registered meanwhile still goes with it.
      mocks.findKeyring.mockResolvedValue(null);
      const response = await createApp().revoke();
      expect(response.status).toBe(200);
      expect(mocks.stepUp.mock.calls[0][1]).toMatchObject({
        alsoCovers: ['admin.second_factor.remove'],
      });
      expect(mocks.revokeKeyring).toHaveBeenCalledWith('admin-1', expect.any(String));
    });

    it('is idempotent: an already revoked credential is 200 again', async () => {
      mocks.transition.mockResolvedValue({ outcome: 'unchanged' });
      const response = await createApp().revoke();
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ id: 'cred-1', status: 'revoked' });
    });

    it('answers 404 for another admin credential without revoking', async () => {
      mocks.coreQueryOne.mockResolvedValue(null);
      const response = await createApp().revoke('cred-of-someone-else');

      expect(response.status).toBe(404);
      expect(mocks.transition).not.toHaveBeenCalled();
      expect(mocks.writeAdminAuditLog).not.toHaveBeenCalled();
    });

    it('answers 404 for a malformed id', async () => {
      const response = await createApp().revoke('bad%20id');
      expect(response.status).toBe(404);
      expect(mocks.transition).not.toHaveBeenCalled();
    });

    it('answers 404 when the credential vanished meanwhile', async () => {
      mocks.transition.mockResolvedValue({ outcome: 'not_found' });
      expect((await createApp().revoke()).status).toBe(404);
    });

    it('answers 409 when the credential cannot be revoked from its state', async () => {
      mocks.transition.mockResolvedValue({ outcome: 'not_allowed', current: 'deferred' });
      expect((await createApp().revoke()).status).toBe(409);
    });

    it.each([
      ['a conflict', { outcome: 'conflict' }],
      ['an error', null],
    ])('answers 503 with Retry-After on %s', async (_name, result) => {
      if (result) mocks.transition.mockResolvedValue(result);
      else mocks.transition.mockRejectedValue(new Error('boom'));
      const response = await createApp().revoke();

      expect(response.status).toBe(503);
      expect(response.headers.get('Retry-After')).toBe('1');
      expect(mocks.writeAdminAuditLog).not.toHaveBeenCalled();
    });

    it.each([
      ['not MFA verified', { mfaVerified: false }],
      ['authenticated too long ago', { authenticationTimeMs: Date.now() - 6 * 60 * 1000 }],
      ['an agent principal', { actorType: 'agent' }],
    ])('requires fresh authentication when %s', async (_name, overrides) => {
      mocks.getAuth.mockReturnValue(freshAuth(overrides));
      const response = await createApp().revoke();

      expect(response.status).toBe(403);
      expect(await response.json()).toEqual({ error: 'wallet_credential_fresh_auth_required' });
      expect(mocks.transition).not.toHaveBeenCalled();
    });

    it('refuses a session switched to another tenant', async () => {
      mocks.queryOne.mockImplementation(async (sql: string) =>
        sql.includes('FROM admin_sessions')
          ? { tenant_id: 'tenant-1', derived_target_tenant_id: 'tenant-2' }
          : { tenant_id: 'tenant-1' }
      );
      expect((await createApp().revoke()).status).toBe(403);
      expect(mocks.transition).not.toHaveBeenCalled();
    });
  });
});
