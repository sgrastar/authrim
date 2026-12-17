import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const sessionStore = {
    getSessionRpc: vi.fn(),
    createSessionRpc: vi.fn(),
    extendSessionRpc: vi.fn(),
  };
  const challengeStore = {
    storeChallengeRpc: vi.fn(),
    consumeChallengeRpc: vi.fn(),
  };

  return {
    sessionStore,
    challengeStore,
    getCookie: vi.fn(),
    setCookie: vi.fn(),
    getSessionStoreBySessionId: vi.fn(() => ({ stub: sessionStore })),
    getChallengeStoreByChallengeId: vi.fn(async () => challengeStore),
    isShardedSessionId: vi.fn((sessionId: string) => /^\d+_session_/.test(sessionId)),
    getTenantIdFromContext: vi.fn(() => 'default'),
    hasPIIDatabase: vi.fn(() => false),
    createPIIContextFromHono: vi.fn(),
    generateCheckSessionIframeHtml: vi.fn(
      (issuerUrl: string, nonce: string) =>
        `<html><script nonce="${nonce}">window.issuer=${JSON.stringify(issuerUrl)}</script></html>`
    ),
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: {} })),
    loadTenantLoginFlowCompletion: vi.fn(),
    resolveRegistrationCompletionRedirectUrl: vi.fn(),
    resolvePostLoginRedirectUrl: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  };
});

vi.mock('hono/cookie', () => ({
  getCookie: mocks.getCookie,
  setCookie: mocks.setCookie,
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getSessionStoreBySessionId: mocks.getSessionStoreBySessionId,
    getChallengeStoreByChallengeId: mocks.getChallengeStoreByChallengeId,
    isShardedSessionId: mocks.isShardedSessionId,
    getTenantIdFromContext: mocks.getTenantIdFromContext,
    hasPIIDatabase: mocks.hasPIIDatabase,
    createAuthContextFromHono: mocks.createAuthContextFromHono,
    loadTenantLoginFlowCompletion: mocks.loadTenantLoginFlowCompletion,
    resolveRegistrationCompletionRedirectUrl: mocks.resolveRegistrationCompletionRedirectUrl,
    resolvePostLoginRedirectUrl: mocks.resolvePostLoginRedirectUrl,
    createPIIContextFromHono: mocks.createPIIContextFromHono,
    generateCheckSessionIframeHtml: mocks.generateCheckSessionIframeHtml,
    getLogger: vi.fn(() => ({
      module: () => ({
        warn: mocks.warn,
        error: mocks.error,
      }),
    })),
  };
});

function createContext(options: { headers?: Record<string, string>; url?: string } = {}) {
  const headers = Object.fromEntries(
    Object.entries(options.headers ?? {}).map(([key, value]) => [key.toLowerCase(), value])
  );
  const url = options.url ?? 'https://issuer.example.com/session/status';

  return {
    req: {
      path: '/session/status',
      url,
      raw: new Request(url),
      header: vi.fn((name: string) => headers[name.toLowerCase()]),
      json: vi.fn(async () => ({})),
    },
    get: vi.fn((key: string) => (key === 'tenantId' ? 'default' : undefined)),
    env: {},
    json: (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
  };
}

describe('session status OIDC assurance metadata', () => {
  beforeEach(() => {
    mocks.getCookie.mockReset().mockReturnValue('0_session_123');
    mocks.sessionStore.getSessionRpc.mockReset();
    mocks.sessionStore.createSessionRpc.mockReset();
    mocks.sessionStore.extendSessionRpc.mockReset();
    mocks.challengeStore.storeChallengeRpc.mockReset();
    mocks.challengeStore.consumeChallengeRpc.mockReset();
    mocks.getSessionStoreBySessionId.mockClear();
    mocks.getChallengeStoreByChallengeId.mockClear();
    mocks.isShardedSessionId.mockClear();
    mocks.getTenantIdFromContext.mockClear();
    mocks.hasPIIDatabase.mockReset().mockReturnValue(false);
    mocks.createPIIContextFromHono.mockReset();
    mocks.generateCheckSessionIframeHtml.mockClear();
    mocks.warn.mockClear();
    mocks.error.mockClear();
  });

  it('returns auth_time, acr, and amr for active managed browser sessions', async () => {
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: Date.now() + 60_000,
      data: {
        authTime: 1700000123,
        acr: 'urn:mace:incommon:iap:bronze',
        amr: ['passkey'],
      },
    });
    const { sessionStatusHandler } = await import('../session-management');

    const response = await sessionStatusHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      active: true,
      session_id: '0_session_123',
      user_id: 'user_123',
      auth_time: 1700000123,
      acr: 'urn:mace:incommon:iap:bronze',
      amr: ['passkey'],
    });
  }, 15_000);

  it('answers 503 when Core cannot say whether the account may keep its session', async () => {
    mocks.sessionStore.getSessionRpc.mockRejectedValue(new Error('account_lifecycle_unavailable'));
    const { sessionStatusHandler } = await import('../session-management');

    const response = await sessionStatusHandler(createContext() as never);

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
  });

  it('answers 503 to a session refresh when Core cannot be read', async () => {
    mocks.sessionStore.getSessionRpc.mockRejectedValue(new Error('account_lifecycle_unavailable'));
    const { refreshSessionHandler } = await import('../session-management');

    const response = await refreshSessionHandler(createContext() as never);

    expect(response.status).toBe(503);
    expect(await response.json()).toMatchObject({ error: 'temporarily_unavailable' });
  });

  it('skips user profile lookup when the caller requests the basic session shape', async () => {
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: Date.now() + 60_000,
      data: {
        authTime: 1700000123,
      },
    });
    const { sessionStatusHandler } = await import('../session-management');

    const response = await sessionStatusHandler(
      createContext({ url: 'https://issuer.example.com/session/status?include=basic' }) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      active: true,
      session_id: '0_session_123',
      user_id: 'user_123',
      auth_time: 1700000123,
    });
    expect(body).not.toHaveProperty('email');
    expect(body).not.toHaveProperty('name');
    expect(mocks.createPIIContextFromHono).not.toHaveBeenCalled();
    expect(mocks.warn).not.toHaveBeenCalled();
  });

  describe('post sign-in destination (include=post_login)', () => {
    const activeSession = {
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: Date.now() + 60_000,
      data: { authTime: 1700000123 },
    };
    const statusUrl = 'https://issuer.example.com/session/status?include=basic,post_login';

    async function statusOf(url: string) {
      const { sessionStatusHandler } = await import('../session-management');
      return sessionStatusHandler(createContext({ url }) as never);
    }

    beforeEach(() => {
      mocks.sessionStore.getSessionRpc.mockResolvedValue(activeSession);
      mocks.loadTenantLoginFlowCompletion.mockReset();
      mocks.resolveRegistrationCompletionRedirectUrl.mockReset();
      mocks.resolvePostLoginRedirectUrl.mockReset();
    });

    it("returns the sign-in Flow's own destination", async () => {
      mocks.loadTenantLoginFlowCompletion.mockResolvedValue({ behavior: 'account' });
      mocks.resolveRegistrationCompletionRedirectUrl.mockResolvedValue({
        redirectUrl: '/account',
        behavior: 'account',
      });
      const response = await statusOf(statusUrl);
      const body: Record<string, unknown> = await response.json();

      expect(body.post_login_redirect).toBe('/account');
      expect(mocks.resolvePostLoginRedirectUrl).not.toHaveBeenCalled();
    });

    it("falls back to the tenant's destination when the Flow sets none", async () => {
      mocks.loadTenantLoginFlowCompletion.mockResolvedValue(null);
      mocks.resolvePostLoginRedirectUrl.mockResolvedValue({ redirectUrl: '/', behavior: 'home' });
      const response = await statusOf(statusUrl);
      const body: Record<string, unknown> = await response.json();

      expect(body.post_login_redirect).toBe('/');
    });

    it('is not resolved unless asked for', async () => {
      const response = await statusOf('https://issuer.example.com/session/status?include=basic');
      const body: Record<string, unknown> = await response.json();

      expect(body).not.toHaveProperty('post_login_redirect');
      expect(mocks.loadTenantLoginFlowCompletion).not.toHaveBeenCalled();
    });

    it.each([
      ['an expired session', { ...activeSession, expiresAt: Date.now() - 1 }],
      ['a session that is gone', null],
    ])('answers no destination for %s', async (_label, stored) => {
      mocks.sessionStore.getSessionRpc.mockResolvedValue(stored);
      mocks.loadTenantLoginFlowCompletion.mockResolvedValue({ behavior: 'account' });
      const response = await statusOf(statusUrl);
      const body: Record<string, unknown> = await response.json();

      expect(body).toMatchObject({ active: false });
      expect(body).not.toHaveProperty('post_login_redirect');
      expect(mocks.loadTenantLoginFlowCompletion).not.toHaveBeenCalled();
    });

    it('answers no destination for a session id of the wrong form, or none', async () => {
      for (const cookie of ['not-a-sharded-id', undefined]) {
        mocks.getCookie.mockReturnValue(cookie);
        const response = await statusOf(statusUrl);
        const body: Record<string, unknown> = await response.json();
        expect(body).toMatchObject({ active: false });
        expect(body).not.toHaveProperty('post_login_redirect');
      }
      expect(mocks.loadTenantLoginFlowCompletion).not.toHaveBeenCalled();
    });

    it('adds no header of its own: the CORS of the route stays the app middleware', async () => {
      // The handler never sets or reads CORS or cookies, with the destination or without it, so
      // asking for the destination changes nothing for a cross-origin caller (the app-level
      // middleware in index.ts answers for both).
      mocks.loadTenantLoginFlowCompletion.mockResolvedValue(null);
      mocks.resolvePostLoginRedirectUrl.mockResolvedValue({ redirectUrl: '/', behavior: 'home' });
      const headersOf = async (url: string) => [...(await statusOf(url)).headers.entries()].sort();

      expect(await headersOf(statusUrl)).toEqual(
        await headersOf('https://issuer.example.com/session/status?include=basic')
      );
      expect(mocks.setCookie).not.toHaveBeenCalled();
    });

    it('still reports the session when the destination cannot be resolved', async () => {
      mocks.loadTenantLoginFlowCompletion.mockRejectedValue(new Error('db down'));
      const response = await statusOf(statusUrl);
      const body: Record<string, unknown> = await response.json();

      expect(body).toMatchObject({ active: true, user_id: 'user_123' });
      expect(body).not.toHaveProperty('post_login_redirect');
    });
  });

  it('returns inactive no_session without touching the session store when the cookie is absent', async () => {
    mocks.getCookie.mockReturnValue(undefined);
    const { sessionStatusHandler } = await import('../session-management');

    const response = await sessionStatusHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toEqual({
      active: false,
      error: 'no_session',
    });
    expect(mocks.getSessionStoreBySessionId).not.toHaveBeenCalled();
    expect(mocks.sessionStore.getSessionRpc).not.toHaveBeenCalled();
  });

  it('returns inactive session_expired without store lookup for legacy session ids', async () => {
    mocks.getCookie.mockReturnValue('legacy-session-id');
    const { sessionStatusHandler } = await import('../session-management');

    const response = await sessionStatusHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toEqual({
      active: false,
      error: 'session_expired',
    });
    expect(mocks.getSessionStoreBySessionId).not.toHaveBeenCalled();
    expect(mocks.sessionStore.getSessionRpc).not.toHaveBeenCalled();
  });

  it('returns inactive session_expired when the sharded session is missing', async () => {
    mocks.sessionStore.getSessionRpc.mockResolvedValue(null);
    const { sessionStatusHandler } = await import('../session-management');

    const response = await sessionStatusHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toEqual({
      active: false,
      error: 'session_expired',
    });
    expect(mocks.getSessionStoreBySessionId).toHaveBeenCalledWith({}, '0_session_123', 'default');
    expect(mocks.sessionStore.getSessionRpc).toHaveBeenCalledWith('0_session_123');
  });

  it('returns inactive session_expired when the stored session has expired', async () => {
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: Date.now() - 1,
      data: {},
    });
    const { sessionStatusHandler } = await import('../session-management');

    const response = await sessionStatusHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toEqual({
      active: false,
      error: 'session_expired',
    });
  });

  it('falls back to created_at for auth_time when assurance metadata is absent', async () => {
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: Date.now() + 60_000,
      data: {},
    });
    const { sessionStatusHandler } = await import('../session-management');

    const response = await sessionStatusHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      active: true,
      session_id: '0_session_123',
      user_id: 'user_123',
      auth_time: 1700000000,
    });
    expect(body).not.toHaveProperty('acr');
    expect(body).not.toHaveProperty('amr');
  });
});

describe('ITP session token lifecycle', () => {
  beforeEach(() => {
    mocks.getCookie.mockReset().mockReturnValue('0_session_123');
    mocks.sessionStore.getSessionRpc.mockReset();
    mocks.sessionStore.createSessionRpc.mockReset();
    mocks.sessionStore.extendSessionRpc.mockReset();
    mocks.challengeStore.storeChallengeRpc.mockReset();
    mocks.challengeStore.consumeChallengeRpc.mockReset();
    mocks.getSessionStoreBySessionId.mockClear();
    mocks.getChallengeStoreByChallengeId.mockClear();
    mocks.isShardedSessionId.mockClear();
    mocks.getTenantIdFromContext.mockClear();
    mocks.hasPIIDatabase.mockReset().mockReturnValue(false);
    mocks.createPIIContextFromHono.mockReset();
    mocks.generateCheckSessionIframeHtml.mockClear();
    mocks.warn.mockClear();
    mocks.error.mockClear();
  });

  it('issues a short-lived single-use token bound to the active session', async () => {
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: Date.now() + 60_000,
      data: {},
    });
    const { issueSessionTokenHandler } = await import('../session-management');

    const response = await issueSessionTokenHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      expires_in: 300,
    });
    expect(body).not.toHaveProperty('session_id');
    expect(typeof body.token).toBe('string');
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith({
      id: `session_token:${body.token}`,
      tenantId: 'default',
      type: 'session_token',
      userId: 'user_123',
      challenge: body.token,
      ttl: 300,
      metadata: {
        sessionId: '0_session_123',
      },
    });
  });

  it('binds issued session tokens to the browser Origin when present', async () => {
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: Date.now() + 60_000,
      data: {},
    });
    const { issueSessionTokenHandler } = await import('../session-management');

    const response = await issueSessionTokenHandler(
      createContext({ headers: { Origin: 'https://rp.example.com/path' } }) as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(mocks.challengeStore.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `session_token:${body.token}`,
        metadata: {
          sessionId: '0_session_123',
          rpOrigin: 'https://rp.example.com',
        },
      })
    );
  });

  it('rejects session token issuance when no browser session cookie exists', async () => {
    mocks.getCookie.mockReturnValue(undefined);
    const { issueSessionTokenHandler } = await import('../session-management');

    const response = await issueSessionTokenHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(401);
    expect(body).toEqual({
      error: 'invalid_token',
      error_description: 'No active session found',
    });
    expect(mocks.getSessionStoreBySessionId).not.toHaveBeenCalled();
    expect(mocks.challengeStore.storeChallengeRpc).not.toHaveBeenCalled();
  });

  it('verifies a single-use session token and creates an RP-scoped session', async () => {
    const context = createContext();
    context.req.json = vi.fn(async () => ({
      token: 'session-token-123',
      rp_origin: 'https://rp.example.com',
    }));
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'session-token-123',
      userId: 'user_123',
      metadata: {
        sessionId: '0_session_123',
        rpOrigin: 'https://rp.example.com',
      },
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003600000,
      revocationBoundAtMs: 1700000000000,
      data: {},
    });
    mocks.sessionStore.createSessionRpc.mockResolvedValue({
      id: '0_session_rp',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700001800000,
      revocationBoundAtMs: 1700000000000,
      boundContract: 'v1',
      data: {},
    });
    const { verifySessionTokenHandler } = await import('../session-management');

    const response = await verifySessionTokenHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    // The RP session's own expiry, not its parent's.
    expect(body).toEqual({
      session_id: '0_session_rp',
      user_id: 'user_123',
      expires_at: 1700001800000,
      verified: true,
    });
    expect(mocks.challengeStore.consumeChallengeRpc).toHaveBeenCalledWith({
      id: 'session_token:session-token-123',
      tenantId: 'default',
      type: 'session_token',
      challenge: 'session-token-123',
    });
    expect(mocks.sessionStore.createSessionRpc).toHaveBeenCalledWith(
      expect.any(String),
      'user_123',
      86400,
      {
        rpOrigin: 'https://rp.example.com',
        parentSessionId: '0_session_123',
      },
      'default',
      { kind: 'derived', boundAtMs: 1700000000000, source: 'session' }
    );
  });

  it('rejects RP session creation when rp_origin differs from the issued token origin', async () => {
    const context = createContext();
    context.req.json = vi.fn(async () => ({
      token: 'session-token-123',
      rp_origin: 'https://attacker.example.com',
    }));
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'session-token-123',
      userId: 'user_123',
      metadata: {
        sessionId: '0_session_123',
        rpOrigin: 'https://rp.example.com',
      },
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003600000,
      data: {},
    });
    const { verifySessionTokenHandler } = await import('../session-management');

    const response = await verifySessionTokenHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body).toEqual({
      error: 'invalid_request',
      error_description: 'rp_origin does not match the session token origin',
    });
    expect(mocks.sessionStore.createSessionRpc).not.toHaveBeenCalled();
  });

  it('rejects invalid rp_origin values', async () => {
    const context = createContext();
    context.req.json = vi.fn(async () => ({
      token: 'session-token-123',
      rp_origin: 'javascript:alert(1)',
    }));
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'session-token-123',
      userId: 'user_123',
      metadata: {
        sessionId: '0_session_123',
      },
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003600000,
      data: {},
    });
    const { verifySessionTokenHandler } = await import('../session-management');

    const response = await verifySessionTokenHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body).toEqual({
      error: 'invalid_request',
      error_description: 'rp_origin must be an http(s) origin',
    });
    expect(mocks.sessionStore.createSessionRpc).not.toHaveBeenCalled();
  });

  it('rejects verification when the single-use token was consumed already', async () => {
    const context = createContext();
    context.req.json = vi.fn(async () => ({ token: 'session-token-123' }));
    mocks.challengeStore.consumeChallengeRpc.mockRejectedValue(new Error('already used'));
    const { verifySessionTokenHandler } = await import('../session-management');

    const response = await verifySessionTokenHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(401);
    expect(body).toEqual({
      error: 'invalid_token',
      error_description: 'Token not found, expired, or already used',
    });
    expect(mocks.sessionStore.getSessionRpc).not.toHaveBeenCalled();
    expect(mocks.sessionStore.createSessionRpc).not.toHaveBeenCalled();
  });

  it('never returns the OP session when RP session creation fails', async () => {
    const context = createContext();
    context.req.json = vi.fn(async () => ({
      token: 'session-token-123',
      rp_origin: 'https://rp.example.com',
    }));
    mocks.challengeStore.consumeChallengeRpc.mockResolvedValue({
      challenge: 'session-token-123',
      userId: 'user_123',
      metadata: { sessionId: '0_session_123', rpOrigin: 'https://rp.example.com' },
    });
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      expiresAt: 1700003600000,
      data: {},
    });
    mocks.sessionStore.createSessionRpc.mockRejectedValue(new Error('storage unavailable'));
    const { verifySessionTokenHandler } = await import('../session-management');

    const response = await verifySessionTokenHandler(context as never);
    expect(response.status).toBe(500);
    expect(await response.json()).not.toHaveProperty('session_id');
  });

  it('refreshes a cookie session with the requested active TTL extension', async () => {
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003600000,
      data: {},
    });
    const context = createContext();
    context.req.json = vi.fn(async () => ({ extend_seconds: 120 }));
    mocks.sessionStore.extendSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003720000,
      data: {},
    });
    const { refreshSessionHandler } = await import('../session-management');

    const response = await refreshSessionHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toEqual({
      session_id: '0_session_123',
      user_id: 'user_123',
      expires_at: 1700003720000,
      extended_by: 120,
      message: 'Session extended successfully',
    });
    // Bounded by session.max_ttl (30 days by default) from sign-in.
    expect(mocks.sessionStore.extendSessionRpc).toHaveBeenCalledWith(
      '0_session_123',
      120,
      30 * 86400 * 1000
    );
  });

  it('gives the session cookies the extended lifetime when the cookie names the session', async () => {
    vi.useFakeTimers({ now: 1700000000000 });
    try {
      mocks.sessionStore.getSessionRpc.mockResolvedValue({
        id: '0_session_123',
        userId: 'user_123',
        createdAt: 1700000000000,
        expiresAt: 1700003600000,
        data: {},
      });
      mocks.getCookie.mockReturnValue('0_session_123');
      mocks.setCookie.mockClear();
      // Plain http (local development) as well: Secure, as at sign-in.
      const context = createContext({ url: 'http://localhost:8787/api/sessions/refresh' });
      context.req.json = vi.fn(async () => ({ extend_seconds: 3600 }));
      mocks.sessionStore.extendSessionRpc.mockResolvedValue({
        id: '0_session_123',
        userId: 'user_123',
        createdAt: 1700000000000,
        expiresAt: 1700003600000,
        data: {},
      });
      const { refreshSessionHandler } = await import('../session-management');

      expect((await refreshSessionHandler(context as never)).status).toBe(200);
      expect(mocks.setCookie).toHaveBeenCalledWith(
        context,
        'authrim_session',
        '0_session_123',
        expect.objectContaining({ httpOnly: true, secure: true, maxAge: 3600 })
      );
      expect(mocks.setCookie).toHaveBeenCalledWith(
        context,
        'authrim_browser_state',
        expect.any(String),
        expect.objectContaining({ maxAge: 3600 })
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('extends within the tenant’s session.max_ttl, and not at all when refresh is off', async () => {
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003600000,
      data: {},
    });
    const { refreshSessionHandler } = await import('../session-management');
    const withSettings = (settings: Record<string, unknown>) => {
      const context = createContext();
      context.req.json = vi.fn(async () => ({ extend_seconds: 120 }));
      (context as { env: unknown }).env = {
        SETTINGS: { get: vi.fn(async () => JSON.stringify(settings)) },
      };
      return context;
    };
    mocks.sessionStore.extendSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003720000,
      data: {},
    });

    const capped = await refreshSessionHandler(
      withSettings({ 'session.max_ttl': 2 * 86400 * 1000 }) as never
    );
    expect(capped.status).toBe(200);
    expect(mocks.sessionStore.extendSessionRpc).toHaveBeenLastCalledWith(
      '0_session_123',
      120,
      2 * 86400 * 1000
    );

    mocks.sessionStore.extendSessionRpc.mockClear();
    const off = await refreshSessionHandler(
      withSettings({ 'session.refresh_default': false }) as never
    );
    expect(off.status).toBe(403);
    expect(await off.json()).toEqual({
      error: 'access_denied',
      error_description: 'Session extension is disabled',
    });
    expect(mocks.sessionStore.extendSessionRpc).not.toHaveBeenCalled();

    // Turned off with the Settings API's disable operation (its stored marker).
    const disabled = await refreshSessionHandler(
      withSettings({ 'session.refresh_default': '__DISABLED__' }) as never
    );
    expect(disabled.status).toBe(403);
    expect(mocks.sessionStore.extendSessionRpc).not.toHaveBeenCalled();
  });

  it('extends a session as the profile it was made with says, not the tenant', async () => {
    const { refreshSessionHandler } = await import('../session-management');
    const context = createContext();
    context.req.json = vi.fn(async () => ({ extend_seconds: 120 }));
    // The tenant would allow 30 days and extension; the session's profile does not.
    (context as { env: unknown }).env = {
      SETTINGS: { get: vi.fn(async () => JSON.stringify({ 'session.refresh_default': true })) },
    };
    const kept = (extension: Record<string, unknown>) =>
      mocks.sessionStore.getSessionRpc.mockResolvedValue({
        id: '0_session_123',
        userId: 'user_123',
        createdAt: 1700000000000,
        expiresAt: 1700003600000,
        data: { session_profile_id: 'short', session_extension: extension },
      });
    mocks.sessionStore.extendSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003720000,
      data: {},
    });

    kept({ enabled: true, max_lifetime_ms: 86400 * 1000 });
    expect((await refreshSessionHandler(context as never)).status).toBe(200);
    expect(mocks.sessionStore.extendSessionRpc).toHaveBeenLastCalledWith(
      '0_session_123',
      120,
      86400 * 1000
    );

    mocks.sessionStore.extendSessionRpc.mockClear();
    kept({ enabled: false, max_lifetime_ms: 86400 * 1000 });
    expect((await refreshSessionHandler(context as never)).status).toBe(403);
    expect(mocks.sessionStore.extendSessionRpc).not.toHaveBeenCalled();
  });

  it('extends a Default session as the tenant says now, so its switch still stops it', async () => {
    const { refreshSessionHandler } = await import('../session-management');
    const context = createContext();
    context.req.json = vi.fn(async () => ({ extend_seconds: 120 }));
    (context as { env: unknown }).env = {
      SETTINGS: { get: vi.fn(async () => JSON.stringify({ 'session.refresh_default': false })) },
    };
    // Made under Default while extension was on: the tenant has turned it off since.
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003600000,
      data: { session_extension: { enabled: true, max_lifetime_ms: 86400 * 1000 } },
    });
    mocks.sessionStore.extendSessionRpc.mockClear();
    expect((await refreshSessionHandler(context as never)).status).toBe(403);
    expect(mocks.sessionStore.extendSessionRpc).not.toHaveBeenCalled();
  });

  it('does not extend a Default session when the tenant settings cannot be read', async () => {
    const { refreshSessionHandler } = await import('../session-management');
    const context = createContext();
    context.req.json = vi.fn(async () => ({ extend_seconds: 120 }));
    (context as { env: unknown }).env = {
      SETTINGS: { get: vi.fn(async () => '{not json') },
    };
    mocks.sessionStore.getSessionRpc.mockResolvedValue({
      id: '0_session_123',
      userId: 'user_123',
      createdAt: 1700000000000,
      expiresAt: 1700003600000,
      data: {},
    });
    mocks.sessionStore.extendSessionRpc.mockClear();
    expect((await refreshSessionHandler(context as never)).status).toBe(503);
    expect(mocks.sessionStore.extendSessionRpc).not.toHaveBeenCalled();
  });

  it('answers a refresh of a session that is gone as not found', async () => {
    const { refreshSessionHandler } = await import('../session-management');
    const context = createContext();
    context.req.json = vi.fn(async () => ({ extend_seconds: 120 }));
    mocks.sessionStore.getSessionRpc.mockResolvedValue(null);
    expect((await refreshSessionHandler(context as never)).status).toBe(404);
    expect(mocks.sessionStore.extendSessionRpc).not.toHaveBeenCalled();
  });

  it('rejects refresh requests with an unsafe extension duration', async () => {
    const context = createContext();
    context.req.json = vi.fn(async () => ({ extend_seconds: 86401 }));
    const { refreshSessionHandler } = await import('../session-management');

    const response = await refreshSessionHandler(context as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body).toEqual({
      error: 'invalid_request',
      error_description: 'Extension duration must be between 0 and 86400 seconds',
    });
    expect(mocks.sessionStore.extendSessionRpc).not.toHaveBeenCalled();
  });

  it('serves the check-session iframe with a nonce-based CSP and no caching', async () => {
    const { checkSessionIframeHandler } = await import('../session-management');

    const response = await checkSessionIframeHandler(createContext() as never);
    const body = await response.text();
    const csp = response.headers.get('Content-Security-Policy') ?? '';

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('X-Frame-Options')).toBe('ALLOWALL');
    expect(response.headers.get('Cache-Control')).toBe('no-cache, no-store, must-revalidate');
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain('frame-ancestors *');
    expect(csp).toContain("script-src 'nonce-");
    expect(csp).not.toContain('unsafe-inline');
    expect(body).toContain('https://issuer.example.com');
    expect(mocks.generateCheckSessionIframeHtml).toHaveBeenCalledWith(
      'https://issuer.example.com',
      expect.any(String)
    );
  });
});
