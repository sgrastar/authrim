import { beforeEach, describe, expect, it, vi } from 'vitest';

const challengeStore = {
  getChallengeRpc: vi.fn(),
};
const getWebOriginRegistry = vi.fn();
const isIframeOidcAuthEnabled = vi.fn();

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getChallengeStoreByChallengeId: vi.fn(async () => challengeStore),
    resolveAuthCorePersistenceAdapterFromEnv: vi.fn(async (env) => env.DB),
    getWebOriginRegistry,
    isIframeOidcAuthEnabled,
    getLogger: vi.fn(() => ({
      module: () => ({
        error: vi.fn(),
      }),
    })),
  };
});

function createContext(
  challengeId = 'challenge_123',
  env: Record<string, unknown> = {},
  tenantId = 'default'
) {
  return {
    req: {
      path: '/auth/login-challenge',
      query: vi.fn((name: string) => (name === 'challenge_id' ? challengeId : undefined)),
      header: vi.fn(() => undefined),
    },
    env,
    get: vi.fn((key: string) => (key === 'tenantId' ? tenantId : undefined)),
    json: (payload: unknown, status = 200) =>
      new Response(JSON.stringify(payload), {
        status,
        headers: { 'Content-Type': 'application/json' },
      }),
  };
}

describe('login challenge metadata contract', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    getWebOriginRegistry.mockResolvedValue({ origins: [] });
    isIframeOidcAuthEnabled.mockResolvedValue(false);
  });

  it('returns server-authoritative managed browser session metadata and web origins', async () => {
    challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'challenge_123',
      type: 'login',
      userId: 'anonymous',
      metadata: {
        client_id: 'rp_web',
        client_name: 'Example RP',
        redirect_uri: 'https://app.example.com/callback',
        scope: 'openid profile',
        nonce: 'nonce-123',
        prompt: 'login consent',
        max_age: '300',
        acr_values: 'urn:authrim:acr:phishing-resistant urn:authrim:acr:mfa',
        claims: { id_token: { auth_time: { essential: true } } },
        allowed_redirect_origins: [
          'https://app.example.com',
          'https://admin.example.com/settings',
          'not-a-url',
        ],
        session_mode: 'managed_browser_session',
        handoff_methods: ['cookie_session_finalize'],
      },
    });
    const { loginChallengeGetHandler } = await import('../login-challenge');

    const response = await loginChallengeGetHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      challenge_id: 'challenge_123',
      client: {
        client_id: 'rp_web',
        client_name: 'Example RP',
      },
      session_mode: 'managed_browser_session',
      handoff_methods: ['cookie_session_finalize'],
      oidc: {
        prompt: 'login consent',
        max_age: 300,
        acr_values: ['urn:authrim:acr:phishing-resistant', 'urn:authrim:acr:mfa'],
        nonce_present: true,
        claims_present: true,
      },
    });
    expect(body.web_origin_registry).toEqual({
      origins: [
        {
          origin: 'https://app.example.com',
          client_ids: ['rp_web'],
          cors: { allowed: true },
          csp: {},
          handoff_allowed: true,
          iframe_allowed: false,
        },
        {
          origin: 'https://admin.example.com',
          client_ids: ['rp_web'],
          cors: { allowed: true },
          csp: {},
          handoff_allowed: true,
          iframe_allowed: false,
        },
      ],
    });
  });

  it('tells nothing of the signed-in person in the challenge of a re-authentication', async () => {
    challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'challenge_123',
      type: 'reauth',
      userId: 'user_secret_id',
      metadata: {
        client_id: 'rp_web',
        redirect_uri: 'https://app.example.com/callback',
        sessionUserId: 'user_secret_id',
        email: 'person@example.com',
        login_hint: undefined,
      },
    });
    const { loginChallengeGetHandler } = await import('../login-challenge');

    const response = await loginChallengeGetHandler(createContext() as never);
    const text = await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(text)).not.toHaveProperty('user');
    expect(text).not.toContain('user_secret_id');
    expect(text).not.toContain('person@example.com');
  });

  describe('restart_authorization_url ("Use another account")', () => {
    const baseMetadata = {
      client_id: 'rp_web',
      redirect_uri: 'https://app.example.com/callback',
      issuer: 'https://issuer.example.com',
      par_request_uri: 'urn:ietf:params:oauth:request_uri:abc123',
    };

    async function readBody(type: string, metadata: Record<string, unknown>) {
      challengeStore.getChallengeRpc.mockResolvedValue({
        id: 'challenge_123',
        type,
        userId: 'user_123',
        metadata,
      });
      const { loginChallengeGetHandler } = await import('../login-challenge');
      const response = await loginChallengeGetHandler(createContext() as never);
      expect(response.status).toBe(200);
      return (await response.json()) as Record<string, unknown>;
    }

    it('is present for the re-authentication of a PAR request', async () => {
      const body = await readBody('reauth', baseMetadata);
      expect(body.restart_authorization_url).toBe(
        'https://issuer.example.com/authorize?client_id=rp_web&request_uri=urn%3Aietf%3Aparams%3Aoauth%3Arequest_uri%3Aabc123'
      );
    });

    it('is absent for a login challenge', async () => {
      const body = await readBody('login', baseMetadata);
      expect(body).not.toHaveProperty('restart_authorization_url');
    });

    it('is absent when the request was not pushed', async () => {
      const body = await readBody('reauth', { ...baseMetadata, par_request_uri: undefined });
      expect(body).not.toHaveProperty('restart_authorization_url');
    });

    it('is absent for an assurance step-up', async () => {
      const body = await readBody('reauth', {
        ...baseMetadata,
        assurance_step_up: { required_aal: 'aal2', issued_at: 1 },
      });
      expect(body).not.toHaveProperty('restart_authorization_url');
    });
  });

  it('maps token sessions to DPoP handoff when explicit metadata is absent', async () => {
    challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'challenge_123',
      type: 'reauth',
      userId: 'user_123',
      metadata: {
        client_id: 'rp_token',
        redirect_uri: 'https://token.example.com/callback',
        session_mode: 'token_session',
      },
    });
    const { loginChallengeGetHandler } = await import('../login-challenge');

    const response = await loginChallengeGetHandler(createContext() as never);
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      session_mode: 'token_session',
      handoff_methods: ['dpop_token_verify'],
      web_origin_registry: {
        origins: [
          {
            origin: 'https://token.example.com',
            client_ids: ['rp_token'],
            cors: { allowed: true },
            csp: {},
            handoff_allowed: true,
            iframe_allowed: false,
          },
        ],
      },
    });
  });

  it('prefers dedicated web_origin_registry and gates iframe metadata behind tenant flag', async () => {
    isIframeOidcAuthEnabled.mockResolvedValueOnce(true);
    getWebOriginRegistry.mockResolvedValueOnce({
      origins: [
        {
          origin: 'https://app.example.com',
          client_ids: ['rp_web'],
          cors: { allowed: true },
          csp: { frame_ancestors: ['https://app.example.com'] },
          handoff_allowed: true,
          iframe_allowed: true,
        },
      ],
    });
    challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'challenge_123',
      type: 'login',
      userId: 'anonymous',
      metadata: {
        client_id: 'rp_web',
        client_name: 'Example RP',
        redirect_uri: 'https://fallback.example.com/callback',
        allowed_redirect_origins: ['https://fallback.example.com'],
        tenant_id: 'tenant_a',
      },
    });
    const { loginChallengeGetHandler } = await import('../login-challenge');

    const response = await loginChallengeGetHandler(
      createContext('challenge_123', { DB: {}, DEFAULT_TENANT_ID: 'default' }, 'tenant_a') as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(200);
    expect(getWebOriginRegistry).toHaveBeenCalledWith(
      expect.anything(),
      'tenant_a',
      'rp_web',
      expect.anything()
    );
    expect(body.web_origin_registry).toEqual({
      origins: [
        {
          origin: 'https://app.example.com',
          client_ids: ['rp_web'],
          cors: { allowed: true },
          csp: { frame_ancestors: ['https://app.example.com'] },
          handoff_allowed: true,
          iframe_allowed: true,
        },
      ],
    });
  });

  it('rejects login challenge metadata from another tenant', async () => {
    challengeStore.getChallengeRpc.mockResolvedValue({
      id: 'challenge_123',
      type: 'login',
      userId: 'anonymous',
      metadata: {
        client_id: 'rp_web',
        redirect_uri: 'https://app.example.com/callback',
        tenant_id: 'tenant_b',
      },
    });
    const { loginChallengeGetHandler } = await import('../login-challenge');

    const response = await loginChallengeGetHandler(
      createContext('challenge_123', { DB: {}, DEFAULT_TENANT_ID: 'default' }, 'tenant_a') as never
    );
    const body = (await response.json()) as Record<string, unknown>;

    expect(response.status).toBe(400);
    expect(body).toMatchObject({
      error: 'invalid_request',
      error_description: 'Challenge tenant does not match request tenant',
    });
    expect(getWebOriginRegistry).not.toHaveBeenCalled();
    expect(isIframeOidcAuthEnabled).not.toHaveBeenCalled();
  });
  describe('the challenge of a SAML request', () => {
    const samlChallenge = (overrides: Record<string, unknown> = {}) => ({
      id: 'challenge_123',
      tenantId: 'default',
      type: 'reauth',
      userId: 'user_1',
      metadata: {
        protocol: 'saml',
        saml_request_id: '_request-1',
        saml_sp_entity_id: 'https://sp.example.test/entity',
        tenant_id: 'default',
        issuer: 'https://tenant.example.test',
        sessionUserId: 'user_1',
        reauth_issued_at: 1_700_000_000_000,
      },
      ...overrides,
    });

    it('names no client and says nothing of the request or the person', async () => {
      challengeStore.getChallengeRpc.mockResolvedValue(samlChallenge());
      const { loginChallengeGetHandler } = await import('../login-challenge');

      const response = await loginChallengeGetHandler(createContext() as never);
      const body = (await response.json()) as Record<string, unknown>;

      expect(response.status).toBe(200);
      expect(body).toEqual({
        challenge_id: 'challenge_123',
        protocol: 'saml',
        session_mode: 'managed_browser_session',
        handoff_methods: ['cookie_session_finalize'],
        web_origin_registry: { origins: [] },
      });
    });

    it.each([
      ['of another tenant', { tenantId: 'other' }],
      ['that is not a re-authentication', { type: 'login' }],
      [
        'with a tenant in its metadata that is not the request tenant',
        {
          metadata: {
            protocol: 'saml',
            saml_request_id: 'r',
            saml_sp_entity_id: 's',
            tenant_id: 'other',
          },
        },
      ],
      [
        'without the request it is bound to',
        { metadata: { protocol: 'saml', saml_sp_entity_id: 's', tenant_id: 'default' } },
      ],
    ])('refuses a SAML challenge %s', async (_name, change) => {
      challengeStore.getChallengeRpc.mockResolvedValue(samlChallenge(change));
      const { loginChallengeGetHandler } = await import('../login-challenge');

      const response = await loginChallengeGetHandler(createContext() as never);

      expect(response.status).toBe(400);
    });
  });
});
