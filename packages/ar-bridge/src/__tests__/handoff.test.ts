import * as flowPolicy from '@authrim/ar-lib-core/services/direct-auth-flow-policy';
vi.mock('@authrim/ar-lib-core/services/direct-auth-flow-policy', () => ({
  directAuthFlowAllowsMethod: vi.fn().mockResolvedValue(true),
}));
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  consumeChallengeRpc: vi.fn(),
  storeChallengeRpc: vi.fn(),
  storeCodeRpc: vi.fn(),
  getSessionRpc: vi.fn(),
  createSessionRpc: vi.fn(),
  findClientByClientId: vi.fn(),
  findUserById: vi.fn<
    (id: string) => Promise<{
      id: string;
      is_active?: boolean | number;
      email_verified?: boolean | number;
    } | null>
  >(),
  findUserPIIById:
    vi.fn<
      (id: string) => Promise<{ id?: string; email?: string | null; name?: string | null } | null>
    >(),
  extractDPoPProof: vi.fn(),
  validateDPoPProof: vi.fn(),
  resolveEffectiveSettings: vi.fn(),
}));

vi.mock('@authrim/ar-lib-core', async () => ({
  isManagedLoginUiClient: vi.fn(async () => false),
  resolveEffectiveSettings: mocks.resolveEffectiveSettings,
  readExternalProviderUsagePolicy: (
    await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core')
  ).readExternalProviderUsagePolicy,
  sessionAssuranceEvidence: (
    await vi.importActual<typeof import('@authrim/ar-lib-core/services/assurance')>(
      '@authrim/ar-lib-core/services/assurance'
    )
  ).sessionAssuranceEvidence,
  falRequiresSignedPushedRequest: (
    await vi.importActual<typeof import('@authrim/ar-lib-core/services/assurance')>(
      '@authrim/ar-lib-core/services/assurance'
    )
  ).falRequiresSignedPushedRequest,
  CanonicalRuntimeUserStore: class {
    async findById(userId: string) {
      const coreUser = await mocks.findUserById(userId);
      if (!coreUser) return null;
      const piiUser = await mocks.findUserPIIById(userId);
      return {
        id: userId,
        email: piiUser?.email ?? null,
        name: piiUser?.name ?? null,
        email_verified: coreUser.email_verified ? 1 : 0,
      };
    }
  },
  AR_ERROR_CODES: {
    VALIDATION_REQUIRED_FIELD: 'validation_required_field',
    RATE_LIMIT_EXCEEDED: 'rate_limit_exceeded',
    AUTH_ORIGIN_NOT_ALLOWED: 'auth_origin_not_allowed',
    AUTH_CLIENT_NOT_FOUND: 'auth_client_not_found',
    CLIENT_METADATA_INVALID: 'client_metadata_invalid',
    AUTH_INVALID_CODE: 'auth_invalid_code',
    INTERNAL_ERROR: 'internal_error',
    AUTH_SESSION_EXPIRED: 'auth_session_expired',
    USER_INVALID_CREDENTIALS: 'user_invalid_credentials',
  },
  createErrorResponse: (c: any, code: string, options?: unknown) =>
    c.json({ error: code, options }, 400),
  createPhase1ErrorDetails: (code: string) => ({
    code,
    retryable: false,
    severity: 'error',
    user_action: 'reauthenticate',
  }),
  getLogger: () => ({
    module: () => ({
      info: vi.fn(),
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    }),
  }),
  checkRateLimit: vi.fn().mockResolvedValue({ allowed: true }),
  getTenantIdFromContext: vi.fn().mockReturnValue('tenant-123'),
  createAuthContextFromHono: vi.fn(() => ({
    coreAdapter: {},
    repositories: {
      client: {
        findByClientId: mocks.findClientByClientId,
      },
      userCore: {
        findById: mocks.findUserById,
      },
    },
  })),
  resolveAccountDataContextFromHono: vi.fn(async () => undefined),
  createAccountAuthContextFromHono: vi.fn(() => ({ coreAdapter: {} })),
  createPIIContextFromHono: vi.fn(() => ({
    defaultPiiAdapter: {},
    piiRepositories: {
      userPII: {
        findById: mocks.findUserPIIById,
      },
    },
  })),
  hasPIIDatabase: vi.fn().mockReturnValue(true),
  isAllowedOriginForClient: vi.fn().mockReturnValue(true),
  getWebOriginRegistry: vi.fn(async () => ({ origins: [] })),
  cloudflarePresentedOrigin: (
    await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core')
  ).cloudflarePresentedOrigin,
  getChallengeStoreByChallengeId: vi.fn().mockResolvedValue({
    consumeChallengeRpc: mocks.consumeChallengeRpc,
    storeChallengeRpc: mocks.storeChallengeRpc,
  }),
  getSessionStoreBySessionId: vi.fn().mockReturnValue({
    stub: {
      getSessionRpc: mocks.getSessionRpc,
    },
  }),
  getSessionStoreForNewSession: vi.fn().mockResolvedValue({
    sessionId: 'rp-access-token',
    stub: {
      createSessionRpc: mocks.createSessionRpc,
    },
  }),
  isShardedSessionId: vi.fn().mockReturnValue(true),
  extractDPoPProof: mocks.extractDPoPProof,
  validateDPoPProof: mocks.validateDPoPProof,
  getSessionCookieSameSite: vi.fn().mockReturnValue('Lax'),
  resolvePostLoginRedirectUrl: vi.fn().mockResolvedValue({
    redirectUrl: '/',
    behavior: 'home',
  }),
  // A0: a bridge code is Tier 2 (the store answers the bound of today's epoch).
  tier2CodeBound: vi.fn(async () => ({ kind: 'bound', ms: 1_800_000_000_004 })),
}));

import { handleHandoffFinalize, handleHandoffVerify } from '../handlers/handoff';

function createContext(
  url = 'https://issuer.example.com/handoff/verify',
  settings: Record<string, unknown> = {}
) {
  const headers = new Headers({
    Origin: 'https://rp.example.com',
    DPoP: 'dpop-proof',
  });
  const responseHeaders = new Headers();
  const parsedUrl = new URL(url);

  return {
    env: {
      ENVIRONMENT: 'production',
      DPOP_JTI_STORE: {},
      SETTINGS: settings,
      AUTH_RUNTIME_PORTS: { authorizationCodes: { store: mocks.storeCodeRpc } },
    },
    req: {
      method: 'POST',
      url,
      raw: { headers },
      header: (name: string) => headers.get(name),
      query: (name: string) => parsedUrl.searchParams.get(name) ?? undefined,
      json: vi.fn().mockResolvedValue({
        handoff_token: 'handoff-token',
        state: 'state-123',
        client_id: 'client-123',
      }),
    },
    header: (name: string, value: string) => {
      if (name.toLowerCase() === 'set-cookie' && responseHeaders.has(name)) {
        responseHeaders.set(name, `${responseHeaders.get(name)}, ${value}`);
        return;
      }
      responseHeaders.set(name, value);
    },
    json: (body: unknown, status = 200) =>
      new Response(JSON.stringify(body), {
        status,
        headers: responseHeaders,
      }),
  } as unknown as Parameters<typeof handleHandoffVerify>[0];
}

describe('handleHandoffVerify', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.clearAllMocks();
    vi.mocked(flowPolicy.directAuthFlowAllowsMethod).mockResolvedValue(true);
    mocks.extractDPoPProof.mockReturnValue('dpop-proof');
    mocks.validateDPoPProof.mockResolvedValue({ valid: true, jkt: 'jkt-123' });
    mocks.findClientByClientId.mockResolvedValue({
      redirect_uris: JSON.stringify(['https://rp.example.com/callback']),
    });
    mocks.consumeChallengeRpc.mockResolvedValue({
      challenge: 'shard-session-123',
      userId: 'user-123',
      metadata: {
        client_id: 'client-123',
        state: 'state-123',
        aud: 'handoff',
        provider_id: 'provider-123',
        created_at: Date.now(),
      },
    });
    mocks.getSessionRpc.mockResolvedValue({
      id: 'as-session',
      userId: 'user-123',
      expiresAt: Date.now() + 3600000,
      data: {
        amr: ['external_idp'],
        acr: 'urn:mace:incommon:iap:bronze',
      },
    });
    mocks.findUserById.mockResolvedValue({
      id: 'user-123',
      is_active: true,
      email_verified: true,
    });
    mocks.findUserPIIById.mockResolvedValue({
      email: 'user@example.com',
      name: 'Example User',
    });
    mocks.createSessionRpc.mockResolvedValue(undefined);
    mocks.resolveEffectiveSettings.mockResolvedValue({});
  });

  it.each(['denied', 'unavailable'])(
    'does not create a Cookie when service Flow policy is %s',
    async (reason) => {
      if (reason === 'denied')
        vi.mocked(flowPolicy.directAuthFlowAllowsMethod).mockResolvedValue(false);
      else
        vi.mocked(flowPolicy.directAuthFlowAllowsMethod).mockRejectedValue(
          new Error('policy unavailable')
        );
      const response = await handleHandoffFinalize(
        createContext('https://issuer.example.com/handoff/finalize')
      );
      expect(response.status).toBe(reason === 'denied' ? 403 : 503);
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(mocks.createSessionRpc).not.toHaveBeenCalled();
      expect(flowPolicy.directAuthFlowAllowsMethod).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'tenant-123',
        'client-123',
        expect.objectContaining({ method: 'external_idp', provider_id: 'provider-123' }),
        {
          managedSession: false,
          requireCompleted: true,
          completedSession: {
            id: expect.any(String) as unknown,
            userId: expect.any(String) as unknown,
          },
        }
      );
    }
  );

  it('refuses a disabled client before consuming the handoff artifact', async () => {
    mocks.findClientByClientId.mockResolvedValue({
      enabled: false,
      redirect_uris: '["https://rp.example.com/callback"]',
    });
    const response = await handleHandoffVerify(createContext());
    expect(response.status).toBe(400);
    expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it('refuses a handoff at FAL3 before the artifact is spent', async () => {
    mocks.resolveEffectiveSettings.mockResolvedValue({
      'assurance.enabled': true,
      'assurance.default_fal': 'FAL3',
      'assurance.fal3_requires_par': true,
    });

    const response = await handleHandoffVerify(createContext());

    expect(response.status).toBe(400);
    expect((await response.json<{ error: string }>()).error).toBe('unauthorized_client');
    expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it('stops before the artifact is spent while the assurance settings cannot be read', async () => {
    mocks.resolveEffectiveSettings.mockRejectedValue(new Error('KV unavailable'));

    const response = await handleHandoffVerify(createContext());

    expect(response.status).toBe(503);
    expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it('rejects missing DPoP proof with machine-readable details', async () => {
    mocks.extractDPoPProof.mockReturnValue(undefined);

    const response = await handleHandoffVerify(createContext());
    const body = await response.json<{ error: string; error_details?: { code: string } }>();

    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_request');
    expect(body.error_details?.code).toBe('dpop_proof_missing');
    expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it('rejects invalid DPoP proof with machine-readable details', async () => {
    mocks.validateDPoPProof.mockResolvedValue({
      valid: false,
      error_description: 'DPoP proof signature verification failed',
    });

    const response = await handleHandoffVerify(createContext());
    const body = await response.json<{ error: string; error_details?: { code: string } }>();

    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_request');
    expect(body.error_details?.code).toBe('dpop_proof_invalid');
    expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
  });

  it('redeems an SSO handoff into a PKCE-bound canonical artifact without an opaque RP token', async () => {
    const stored = (await mocks.consumeChallengeRpc()) as { metadata: Record<string, unknown> };
    mocks.consumeChallengeRpc.mockResolvedValue({
      ...stored,
      metadata: {
        ...stored.metadata,
        attempt_interaction_id: 'current-flow',
        authorization_challenge_id: 'current-challenge',
        scope: 'openid',
      },
    });
    const source = (await mocks.getSessionRpc()) as { data: Record<string, unknown> };
    mocks.getSessionRpc.mockResolvedValue({
      ...source,
      data: { ...source.data, runtime_interaction_id: 'old-completed-flow' },
    });
    const c = createContext();
    vi.mocked(c.req.json).mockResolvedValue({
      handoff_token: 'handoff-token',
      state: 'state-123',
      client_id: 'client-123',
      response_mode: 'direct_auth',
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
    });
    const response = await handleHandoffVerify(c);
    expect(response.status).toBe(200);
    const result = await response.json<Record<string, unknown>>();
    expect(typeof result.direct_auth_artifact).toBe('string');
    expect(result.expires_in).toBe(60);
    expect(result).not.toHaveProperty('access_token');
    expect(result).not.toHaveProperty('user');
    expect(result).not.toHaveProperty('session');
    expect(mocks.createSessionRpc).not.toHaveBeenCalled();
    expect(mocks.storeCodeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        bound: { kind: 'bound', ms: 1_800_000_000_004 },
        code: result.direct_auth_artifact,
        codeChallenge: 'a'.repeat(43),
        codeChallengeMethod: 'S256',
        clientId: 'client-123',
        dpopJkt: 'jkt-123',
        ttlSeconds: 60,
        scope: 'openid',
      })
    );
    expect(mocks.storeChallengeRpc).toHaveBeenCalledWith(
      expect.objectContaining({
        id: `direct_auth:${String(result.direct_auth_artifact)}`,
        type: 'direct_auth_code',
        userId: 'user-123',
        challenge: 'a'.repeat(43),
        ttl: 60,
        metadata: {
          method: 'external_idp',
          client_id: 'client-123',
          channel: 'browser',
          provider_id: 'provider-123',
          attempt_interaction_id: 'current-flow',
          authorization_challenge_id: 'current-challenge',
          scope: 'openid',
          created_at: expect.any(Number) as unknown,
          code_data: expect.objectContaining({
            clientId: 'client-123',
            userId: 'user-123',
            dpopJkt: 'jkt-123',
          }) as unknown,
        },
      })
    );
  });
  it('does not reinterpret a SAML cookie handoff as an external-provider token grant', async () => {
    const artifact = (await mocks.consumeChallengeRpc()) as { metadata: Record<string, unknown> };
    mocks.consumeChallengeRpc.mockResolvedValue({
      ...artifact,
      metadata: { ...artifact.metadata, aud: 'saml_sp_cookie_handoff' },
    });
    const c = createContext();
    vi.mocked(c.req.json).mockResolvedValue({
      handoff_token: 'handoff-token',
      state: 'state-123',
      client_id: 'client-123',
      response_mode: 'direct_auth',
      code_challenge: 'a'.repeat(43),
      code_challenge_method: 'S256',
    });
    expect((await handleHandoffVerify(c)).status).toBe(400);
    expect(mocks.storeChallengeRpc).not.toHaveBeenCalled();
  });
  it.each(['bad_pkce', 'missing_pkce', 'unknown_mode'])(
    'refuses invalid canonical handoff before consumption: %s',
    async (scenario) => {
      const c = createContext();
      vi.mocked(c.req.json).mockResolvedValue({
        handoff_token: 'handoff-token',
        state: 'state-123',
        client_id: 'client-123',
        response_mode: scenario === 'unknown_mode' ? 'tokens' : 'direct_auth',
        code_challenge: scenario === 'missing_pkce' ? undefined : 'bad',
        code_challenge_method: 'S256',
      });
      expect((await handleHandoffVerify(c)).status).toBe(400);
      expect(mocks.consumeChallengeRpc).not.toHaveBeenCalled();
    }
  );
  it.each(['expired', 'different_user'])(
    'does not exchange an unusable AS session: %s',
    async (scenario) => {
      mocks.getSessionRpc.mockResolvedValue({
        userId: scenario === 'different_user' ? 'other' : 'user-123',
        expiresAt: scenario === 'expired' ? Date.now() - 1 : Date.now() + 3600000,
      });
      expect((await handleHandoffVerify(createContext())).status).toBe(400);
      expect(mocks.createSessionRpc).not.toHaveBeenCalled();
      expect(mocks.storeChallengeRpc).not.toHaveBeenCalled();
    }
  );

  it('returns a pure DPoP token response by default and binds the RP token to the DPoP key', async () => {
    const response = await handleHandoffVerify(createContext());
    const body = await response.json<Record<string, unknown>>();

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      token_type: 'DPoP',
      access_token: 'rp-access-token',
      expires_in: 3600,
    });
    expect(body.session).toBeUndefined();
    expect(body.user).toBeUndefined();
    expect(mocks.validateDPoPProof).toHaveBeenCalledWith(
      'dpop-proof',
      'POST',
      'https://issuer.example.com/handoff/verify',
      undefined,
      expect.any(Object),
      'client-123',
      'tenant-123'
    );
    expect(mocks.createSessionRpc).toHaveBeenCalledWith(
      'rp-access-token',
      'user-123',
      3600,
      expect.objectContaining({
        token_type: 'DPoP',
        cnf: { jkt: 'jkt-123' },
      }),
      'tenant-123',
      { kind: 'unchanged', path: 'bridge:handoff' }
    );
  });

  it('carries a verified new upstream login to the RP session, to complete a re-authentication', async () => {
    mocks.getSessionRpc.mockResolvedValue({
      userId: 'user-123',
      expiresAt: Date.now() + 3600000,
      data: {
        amr: ['external_idp'],
        acr: 'urn:mace:incommon:iap:bronze',
        reauth_proven_amr: ['external_idp'],
        reauth_proven_at: 1_700_000_000_000,
      },
    });

    const response = await handleHandoffVerify(createContext());

    expect(response.status).toBe(200);
    expect(mocks.createSessionRpc).toHaveBeenCalledWith(
      'rp-access-token',
      'user-123',
      3600,
      expect.objectContaining({
        reauth_proven_amr: ['external_idp'],
        reauth_proven_at: 1_700_000_000_000,
      }),
      'tenant-123',
      { kind: 'unchanged', path: 'bridge:handoff' }
    );
  });

  describe("the tenant's sign-in switch for the provider a sign-in's artifact names", () => {
    const usageKey = { providerId: 'provider-a', ids: ['provider-a', 'corp'] };
    const artifact = (extra: Record<string, unknown>) => ({
      challenge: 'shard-session-123',
      userId: 'user-123',
      metadata: {
        client_id: 'client-123',
        state: 'state-123',
        aud: 'handoff',
        created_at: Date.now(),
        ...extra,
      },
    });
    const settingsWith = (usage: unknown) => ({
      get: vi.fn(async (key: string) => {
        if (key !== 'settings:tenant:tenant-123:authentication-methods') return null;
        if (usage === 'unreadable') return '{';
        return JSON.stringify({
          'authentication-methods.external_provider_usage': JSON.stringify(usage),
        });
      }),
    });
    const entry = (fields: Record<string, unknown>) => [
      { id: 'corp', providerId: 'provider-a', ...fields },
    ];
    const url = 'https://issuer.example.com/handoff/verify';

    it('refuses the artifact, making no session, when the tenant turned the provider off since', async () => {
      mocks.consumeChallengeRpc.mockResolvedValue(
        artifact({ external_provider_usage_key: usageKey })
      );

      const response = await handleHandoffVerify(
        createContext(url, settingsWith(entry({ loginEnabled: false })))
      );

      expect(response.status).toBe(403);
      expect((await response.json<{ error: string }>()).error).toBe('access_denied');
      expect(mocks.getSessionRpc).not.toHaveBeenCalled();
      expect(mocks.createSessionRpc).not.toHaveBeenCalled();
    });

    it('refuses the cookie-only finalize the same way', async () => {
      mocks.consumeChallengeRpc.mockResolvedValue(
        artifact({ external_provider_usage_key: usageKey })
      );

      const response = await handleHandoffFinalize(
        createContext(
          url.replace('verify', 'finalize'),
          settingsWith(entry({ loginEnabled: false }))
        )
      );

      expect(response.status).toBe(403);
      expect(response.headers.get('set-cookie')).toBeNull();
      expect(mocks.createSessionRpc).not.toHaveBeenCalled();
    });

    it('answers 503, making no session, when the switches cannot be read', async () => {
      mocks.consumeChallengeRpc.mockResolvedValue(
        artifact({ external_provider_usage_key: usageKey })
      );

      const response = await handleHandoffVerify(createContext(url, settingsWith('unreadable')));

      expect(response.status).toBe(503);
      expect(response.headers.get('retry-after')).toBe('1');
      expect(mocks.createSessionRpc).not.toHaveBeenCalled();
    });

    it('refuses an artifact whose provider keys are malformed', async () => {
      mocks.consumeChallengeRpc.mockResolvedValue(
        artifact({ external_provider_usage_key: { providerId: '', ids: 'corp' } })
      );

      const response = await handleHandoffVerify(createContext(url));

      expect(response.status).toBe(400);
      expect(mocks.createSessionRpc).not.toHaveBeenCalled();
    });

    it.each([
      ['nothing saved for the tenant', null],
      ['an entry that leaves the switch out', entry({ signupEnabled: false })],
      ['an explicit on', entry({ loginEnabled: true })],
    ])('redeems the artifact as before with %s', async (_label, usage) => {
      mocks.consumeChallengeRpc.mockResolvedValue(
        artifact({ external_provider_usage_key: usageKey })
      );

      const response = await handleHandoffVerify(
        createContext(url, usage === null ? { get: vi.fn(async () => null) } : settingsWith(usage))
      );

      expect(response.status).toBe(200);
      expect(mocks.createSessionRpc).toHaveBeenCalledOnce();
    });

    it.each([
      ['a sign-up-only provider', { loginEnabled: false, signupEnabled: true }, 'signup', 200],
      ['a sign-in-only provider', { loginEnabled: true, signupEnabled: false }, 'signup', 200],
      [
        'a provider turned off for both',
        { loginEnabled: false, signupEnabled: false },
        'signup',
        403,
      ],
      ['a sign-up-only provider', { loginEnabled: false, signupEnabled: true }, undefined, 403],
      ['a sign-up-only provider', { loginEnabled: false, signupEnabled: true }, 'login', 403],
    ])(
      'with %s, answers an artifact whose sign-in usage is %s with %i',
      async (_label, fields, usage, status) => {
        mocks.consumeChallengeRpc.mockResolvedValue(
          artifact({
            external_provider_usage_key: usageKey,
            ...(usage === undefined ? {} : { external_provider_usage: usage }),
          })
        );

        const response = await handleHandoffVerify(
          createContext(url, settingsWith(entry(fields))) as Parameters<
            typeof handleHandoffVerify
          >[0]
        );

        expect(response.status).toBe(status);
        expect(mocks.createSessionRpc).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
      }
    );

    it('does not check an artifact that names no provider (a re-authentication or a silent sign-in)', async () => {
      mocks.consumeChallengeRpc.mockResolvedValue(artifact({}));

      const response = await handleHandoffVerify(
        createContext(url, settingsWith(entry({ loginEnabled: false })))
      );

      expect(response.status).toBe(200);
    });
  });

  it('returns session and user extensions only for include=session,user', async () => {
    const response = await handleHandoffVerify(
      createContext('https://issuer.example.com/handoff/verify?include=session,user')
    );
    const body = await response.json<Record<string, any>>();

    expect(response.status).toBe(200);
    expect(body.session).toMatchObject({
      id: 'rp-access-token',
      userId: 'user-123',
    });
    expect(body.user).toMatchObject({
      id: 'user-123',
      email: 'user@example.com',
      name: 'Example User',
      emailVerified: true,
    });
  });

  it('rejects handoff artifacts older than the default TTL', async () => {
    mocks.consumeChallengeRpc.mockResolvedValueOnce({
      challenge: 'shard-session-123',
      userId: 'user-123',
      metadata: {
        client_id: 'client-123',
        state: 'state-123',
        aud: 'handoff',
        created_at: Date.now() - 61_000,
      },
    });

    const response = await handleHandoffVerify(createContext());
    const body = await response.json<{ error: string }>();

    expect(response.status).toBe(400);
    expect(body.error).toBe('auth_invalid_code');
    expect(mocks.createSessionRpc).not.toHaveBeenCalled();
  });

  it('honors a clamped client handoff artifact TTL policy', async () => {
    mocks.findClientByClientId.mockResolvedValueOnce({
      redirect_uris: JSON.stringify(['https://rp.example.com/callback']),
      handoff_artifact_ttl_seconds: 120,
    });
    mocks.consumeChallengeRpc.mockResolvedValueOnce({
      challenge: 'shard-session-123',
      userId: 'user-123',
      metadata: {
        client_id: 'client-123',
        state: 'state-123',
        aud: 'handoff',
        created_at: Date.now() - 61_000,
      },
    });

    const response = await handleHandoffVerify(createContext());

    expect(response.status).toBe(200);
    expect(mocks.createSessionRpc).toHaveBeenCalled();
  });

  it('rejects unsupported include values', async () => {
    const response = await handleHandoffVerify(
      createContext('https://issuer.example.com/handoff/verify?include=user,session')
    );
    const body = await response.json<{ error: string; error_description: string }>();

    expect(response.status).toBe(400);
    expect(body.error).toBe('invalid_request');
    expect(body.error_description).toContain('include=session,user');
    expect(mocks.extractDPoPProof).not.toHaveBeenCalled();
  });

  it('finalizes cookie-only handoff without returning an access token', async () => {
    const response = await handleHandoffFinalize(
      createContext('https://issuer.example.com/handoff/finalize')
    );
    const body = await response.json<Record<string, unknown>>();
    const setCookie = response.headers.get('set-cookie') ?? '';

    expect(response.status).toBe(200);
    expect(body).toMatchObject({
      ok: true,
      expires_in: 3600,
      redirect_url: '/',
    });
    expect(body.access_token).toBeUndefined();
    expect(body.refresh_token).toBeUndefined();
    expect(setCookie).toContain('authrim_session=rp-access-token');
    expect(setCookie).toContain('HttpOnly');
    expect(setCookie).toContain('SameSite=Lax');
    expect(setCookie).toContain('Secure');
    expect(mocks.validateDPoPProof).not.toHaveBeenCalled();
    expect(mocks.createSessionRpc).toHaveBeenCalledWith(
      'rp-access-token',
      'user-123',
      3600,
      expect.objectContaining({
        token_type: 'Cookie',
      }),
      'tenant-123',
      { kind: 'unchanged', path: 'bridge:handoff' }
    );
    expect(mocks.createSessionRpc.mock.calls.at(-1)?.[3]).not.toHaveProperty('cnf');
  });

  it('finalizes SAML SP cookie handoff when origin matches the artifact origin', async () => {
    mocks.consumeChallengeRpc.mockResolvedValueOnce({
      challenge: 'shard-session-123',
      userId: 'user-123',
      metadata: {
        state: 'state-123',
        aud: 'saml_sp_cookie_handoff',
        created_at: Date.now(),
        origin: 'https://rp.example.com',
      },
    });

    const response = await handleHandoffFinalize(
      createContext('https://issuer.example.com/handoff/finalize')
    );

    expect(response.status).toBe(200);
    expect(mocks.createSessionRpc).toHaveBeenCalledWith(
      'rp-access-token',
      'user-123',
      3600,
      expect.objectContaining({
        token_type: 'Cookie',
      }),
      'tenant-123',
      { kind: 'unchanged', path: 'bridge:handoff' }
    );
  });

  it('uses the handoff artifact once for cookie-only finalize', async () => {
    mocks.consumeChallengeRpc
      .mockResolvedValueOnce({
        challenge: 'shard-session-123',
        userId: 'user-123',
        metadata: {
          client_id: 'client-123',
          state: 'state-123',
          aud: 'handoff',
          created_at: Date.now(),
        },
      })
      .mockRejectedValueOnce(new Error('already consumed'));

    const first = await handleHandoffFinalize(
      createContext('https://issuer.example.com/handoff/finalize')
    );
    const second = await handleHandoffFinalize(
      createContext('https://issuer.example.com/handoff/finalize')
    );
    const secondBody = await second.json<{ error: string }>();

    expect(first.status).toBe(200);
    expect(second.status).toBe(400);
    expect(secondBody.error).toBe('auth_invalid_code');
    expect(mocks.consumeChallengeRpc).toHaveBeenCalledTimes(2);
  });
});
