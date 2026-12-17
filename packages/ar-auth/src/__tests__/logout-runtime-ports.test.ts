/**
 * RP-initiated logout on a runtime with ports (no Durable Object bindings): the id_token_hint is
 * verified with the key port's keys, its sid is resolved through the session-client store, the
 * sessions are ended through the sessions port and their records purged afterwards. A store that
 * cannot answer stops the logout before anything is ended (503), and logout propagation, which the
 * declared surface does not mount, is never attempted: it is recorded as not sent.
 */
import { Hono } from 'hono';
import { beforeAll, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { SignJWT, exportJWK, generateKeyPair, type JWK } from 'jose';
import type { Env, OidcProtocolSurface } from '@authrim/ar-lib-core';

const m = vi.hoisted(() => ({
  createAuditLog: vi.fn(async () => undefined),
  publishEvent: vi.fn(async () => undefined),
  isNativeSSOEnabled: vi.fn(async () => true),
  getUIConfig: vi.fn(),
  reportLogoutNotSent: vi.fn(async () => ({ sessions: 1, clients: 1 })),
  resolveLogoutIssuerWithRetry: vi.fn(async () => 'https://id.example.test'),
  resolveLogoutConfig: vi.fn(),
  sendBackchannelLogoutFanout: vi.fn(async () => null),
  sendLogoutWebhookFanout: vi.fn(async () => null),
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  ...m,
}));

import { frontChannelLogoutHandler } from '../logout';

const ISSUER = 'https://id.example.test';
const LOGIN = 'https://login.example.test';
const RP = 'https://rp.example.test';
const TENANT = 'default';
const COOKIE_SESSION = 'g1:apac:0:session_cookieAAAAAAAAAAAAAAAAAA';
const HINTED_SESSION = 'g1:apac:0:session_hintedBBBBBBBBBBBBBBBBBB';
const CONFIRMATION = 'confirm-123';

const SURFACE: OidcProtocolSurface = {
  version: 2,
  endpoints: [
    'discovery',
    'jwks',
    'webfinger',
    'authorization',
    'token',
    'userinfo',
    'end_session',
  ],
  grantTypes: ['authorization_code'],
  responseTypes: ['code'],
  responseModes: ['query', 'form_post'],
  subjectTypes: ['public'],
  tokenEndpointAuthMethods: ['client_secret_basic', 'none'],
  requestObjects: { byValue: true },
  logout: ['rp_initiated'],
  features: ['dpop', 'resource_indicators'],
};

let signingKey: CryptoKey;
let publicJwk: JWK;

beforeAll(async () => {
  const pair = await generateKeyPair('RS256');
  signingKey = pair.privateKey;
  publicJwk = { ...(await exportJWK(pair.publicKey)), kid: 'k1', alg: 'RS256', use: 'sig' };
});

async function idToken(claims: Record<string, unknown> = {}): Promise<string> {
  return new SignJWT({ sub: 'user-1', sid: 'rp-sid-1', ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
    .setIssuer(ISSUER)
    .setAudience('app-1')
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(signingKey);
}

interface Fixture {
  env: Env;
  sessionClients: {
    register: ReturnType<typeof vi.fn>;
    list: Mock<(input: { tenantId: string; sessionId: string }) => Promise<unknown[]>>;
    resolveOidcSid: ReturnType<typeof vi.fn>;
    purgeEndedSessions: ReturnType<typeof vi.fn>;
  };
  sessionStore: {
    getSessionRpc: ReturnType<typeof vi.fn>;
    invalidateSessionRpc: ReturnType<typeof vi.fn>;
  };
  forSession: ReturnType<typeof vi.fn>;
  getPublicKeys: ReturnType<typeof vi.fn>;
  /** The propagation details oauth_clients holds for the session's app. */
  clientDetails: Record<string, unknown>;
  sql: string[];
}

function fixture(): Fixture {
  const sessionStore = {
    getSessionRpc: vi.fn(async (id: string) => ({
      id,
      userId: 'user-1',
      tenantId: TENANT,
      expiresAt: Date.now() + 60_000,
      createdAt: Date.now(),
      data: {},
    })),
    invalidateSessionRpc: vi.fn(async () => true),
  };
  const forSession = vi.fn(() => sessionStore);
  const sessionClients = {
    register: vi.fn(),
    list: vi.fn(async ({ sessionId }: { tenantId: string; sessionId: string }) => [
      {
        id: `record-${sessionId}`,
        tenant_id: TENANT,
        session_id: sessionId,
        client_id: 'app-1',
        oidc_sid: 'rp-sid-1',
        first_token_at: 1,
        last_token_at: 1,
        last_seen_at: null,
      },
    ]),
    resolveOidcSid: vi.fn(async () => HINTED_SESSION),
    purgeEndedSessions: vi.fn(async () => undefined),
  };
  const getPublicKeys = vi.fn(async () => ({ keys: [publicJwk] }));
  const sql: string[] = [];
  const self: Fixture = {
    env: {} as Env,
    sessionClients,
    sessionStore,
    forSession,
    getPublicKeys,
    clientDetails: {},
    sql,
  };
  const coreDb = {
    query: vi.fn(async (statement: string) => {
      sql.push(statement.replace(/\s+/gu, ' ').trim());
      if (statement.includes('backchannel_logout_uri')) {
        return [{ client_id: 'app-1', client_name: 'App', ...self.clientDetails }];
      }
      return [];
    }),
    queryOne: vi.fn(async (statement: string) => {
      sql.push(statement.replace(/\s+/gu, ' ').trim());
      if (statement.includes('FROM oauth_clients')) {
        return {
          client_id: 'app-1',
          tenant_id: TENANT,
          redirect_uris: JSON.stringify([`${RP}/callback`]),
          post_logout_redirect_uris: JSON.stringify([`${RP}/signed-out`]),
          grant_types: JSON.stringify(['authorization_code']),
          response_types: JSON.stringify(['code']),
        };
      }
      return null;
    }),
    execute: vi.fn(),
    transaction: vi.fn(),
    batch: vi.fn(),
    isHealthy: vi.fn(),
    getType: vi.fn(() => 'postgres'),
    close: vi.fn(),
  };
  self.env = {
    ISSUER_URL: ISSUER,
    DEFAULT_TENANT_ID: TENANT,
    AUTH_RUNTIME_PORTS: {
      sessions: { newSessionId: vi.fn(), forSession },
      sessionClients,
    },
    KEY_RUNTIME_PORTS: { getPublicKeys },
    RUNTIME_DATA_PORTS: {},
    OIDC_PROTOCOL_SURFACE: SURFACE,
    __coreDb: coreDb,
  } as unknown as Env;
  return self;
}

async function logout(
  f: Fixture,
  form: Record<string, string>,
  cookies: Record<string, string> = {
    authrim_session: COOKIE_SESSION,
    authrim_logout_confirmation: CONFIRMATION,
  }
) {
  const app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    c.set('tenantId' as never, TENANT as never);
    c.set(
      'tenantMetadataContext' as never,
      {
        tenantId: TENANT,
        coreDb: (f.env as unknown as { __coreDb: unknown }).__coreDb,
      } as never
    );
    await next();
  });
  app.all('/logout', frontChannelLogoutHandler);
  const pending: Promise<unknown>[] = [];
  const execution = {
    waitUntil: (promise: Promise<unknown>) => pending.push(promise),
    passThroughOnException: () => undefined,
    props: {},
  } as unknown as ExecutionContext;
  const response = await app.request(
    `${ISSUER}/logout`,
    {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: Object.entries(cookies)
          .map(([name, value]) => `${name}=${value}`)
          .join('; '),
      },
      body: new URLSearchParams({ confirmation_token: CONFIRMATION, ...form }).toString(),
    },
    f.env,
    execution
  );
  // Lambda awaits every background promise before the invocation ends.
  await Promise.all(pending);
  return response;
}

beforeEach(() => {
  vi.clearAllMocks();
  m.getUIConfig.mockResolvedValue({
    baseUrl: LOGIN,
    paths: { loggedOut: '/logged-out', error: '/error' },
  });
});

describe('RP-initiated logout on a runtime with ports', () => {
  it('ends the cookie session and the session the hint names, then purges their records', async () => {
    const f = fixture();
    const response = await logout(f, {
      id_token_hint: await idToken(),
      post_logout_redirect_uri: `${RP}/signed-out`,
      state: 's1',
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain(`${RP}/signed-out?state=s1`);
    // The hint was verified with the key port's keys, and its sid resolved through the store.
    expect(f.getPublicKeys).toHaveBeenCalledWith({ tenantId: TENANT, set: 'oidc' });
    expect(f.sessionClients.resolveOidcSid).toHaveBeenCalledWith({
      tenantId: TENANT,
      oidcSid: 'rp-sid-1',
    });
    // Both sessions ended through the sessions port.
    expect(f.forSession).toHaveBeenCalledWith({ tenantId: TENANT, sessionId: COOKIE_SESSION });
    expect(f.forSession).toHaveBeenCalledWith({ tenantId: TENANT, sessionId: HINTED_SESSION });
    expect(f.sessionStore.invalidateSessionRpc).toHaveBeenCalledWith(COOKIE_SESSION);
    expect(f.sessionStore.invalidateSessionRpc).toHaveBeenCalledWith(HINTED_SESSION);
    // Each session's apps read once, then the ended sessions purged.
    expect(f.sessionClients.list).toHaveBeenCalledTimes(2);
    expect(f.sessionClients.purgeEndedSessions).toHaveBeenCalledWith({
      tenantId: TENANT,
      sessionIds: [COOKIE_SESSION, HINTED_SESSION],
    });
    // Cookies are cleared.
    const cookies = response.headers.getSetCookie().join('\n');
    expect(cookies).toMatch(/authrim_session=;/u);
    // Nothing the surface does not mount was tried, and no Native SSO setting was read.
    expect(m.resolveLogoutIssuerWithRetry).not.toHaveBeenCalled();
    expect(m.resolveLogoutConfig).not.toHaveBeenCalled();
    expect(m.sendBackchannelLogoutFanout).not.toHaveBeenCalled();
    expect(m.sendLogoutWebhookFanout).not.toHaveBeenCalled();
    expect(m.isNativeSSOEnabled).not.toHaveBeenCalled();
    // No app was registered for propagation: nothing is recorded as not sent.
    expect(m.reportLogoutNotSent).toHaveBeenCalledWith(
      f.env,
      expect.objectContaining({
        reason: 'logout_propagation_unavailable',
        sessions: [],
      })
    );
  });

  it('ends a session found by the hint alone (no cookie)', async () => {
    const f = fixture();
    const response = await logout(
      f,
      { id_token_hint: await idToken() },
      { authrim_logout_confirmation: CONFIRMATION }
    );
    expect(response.status).toBe(200);
    expect(f.sessionStore.invalidateSessionRpc).toHaveBeenCalledTimes(1);
    expect(f.sessionStore.invalidateSessionRpc).toHaveBeenCalledWith(HINTED_SESSION);
    expect(f.sessionClients.purgeEndedSessions).toHaveBeenCalledWith({
      tenantId: TENANT,
      sessionIds: [HINTED_SESSION],
    });
    // Signed out without a post-logout URI: the login UI's own page, not the issuer's.
    expect(await response.text()).toContain(`${LOGIN}/logged-out`);
  });

  it('treats an alias not found as a session already gone', async () => {
    const f = fixture();
    f.sessionClients.resolveOidcSid.mockResolvedValue(null);
    const response = await logout(f, { id_token_hint: await idToken() });
    expect(response.status).toBe(200);
    expect(f.sessionStore.invalidateSessionRpc).toHaveBeenCalledTimes(1);
    expect(f.sessionStore.invalidateSessionRpc).toHaveBeenCalledWith(COOKIE_SESSION);
  });

  it('answers 503 and ends nothing when the sid alias cannot be resolved', async () => {
    const f = fixture();
    f.sessionClients.resolveOidcSid.mockRejectedValue(new Error('connection reset'));
    const response = await logout(f, { id_token_hint: await idToken() });
    expect(response.status).toBe(503);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'oidc_sid_alias_unavailable',
    });
    expect(f.sessionStore.invalidateSessionRpc).not.toHaveBeenCalled();
    expect(f.sessionClients.purgeEndedSessions).not.toHaveBeenCalled();
    // The cookies are kept, so the same logout can be sent again.
    expect(response.headers.getSetCookie()).toEqual([]);
  });

  it("answers 503 and ends nothing when a session's apps cannot be read", async () => {
    const f = fixture();
    f.sessionClients.list.mockImplementation(({ sessionId }: { sessionId: string }) =>
      sessionId === HINTED_SESSION
        ? Promise.reject(new Error('connection reset'))
        : Promise.resolve([])
    );
    const response = await logout(f, { id_token_hint: await idToken() });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'logout_targets_unavailable',
    });
    expect(f.sessionStore.invalidateSessionRpc).not.toHaveBeenCalled();
    expect(f.sessionClients.purgeEndedSessions).not.toHaveBeenCalled();
  });

  it('names a missing session-client store', async () => {
    const f = fixture();
    delete (f.env.AUTH_RUNTIME_PORTS as { sessionClients?: unknown }).sessionClients;
    const response = await logout(f, { id_token_hint: await idToken() });
    expect(response.status).toBe(503);
    expect(await response.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'session_client_store_unavailable',
    });
    expect(f.sessionStore.invalidateSessionRpc).not.toHaveBeenCalled();
  });

  it('ignores a hint the key port did not sign: only the cookie session ends', async () => {
    const f = fixture();
    const other = await generateKeyPair('RS256');
    const forged = await new SignJWT({ sub: 'user-2', sid: 'rp-sid-9' })
      .setProtectedHeader({ alg: 'RS256', kid: 'k1' })
      .setIssuer(ISSUER)
      .setAudience('app-1')
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(other.privateKey);
    const response = await logout(f, { id_token_hint: forged });
    expect(response.status).toBe(200);
    expect(f.sessionClients.resolveOidcSid).not.toHaveBeenCalled();
    expect(f.sessionStore.invalidateSessionRpc).toHaveBeenCalledTimes(1);
    expect(f.sessionStore.invalidateSessionRpc).toHaveBeenCalledWith(COOKIE_SESSION);
  });

  it('sends no propagation to an app registered for it, records it as not sent, still ends and purges', async () => {
    const f = fixture();
    f.clientDetails = {
      backchannel_logout_uri: `${RP}/bc`,
      backchannel_logout_session_required: 1,
      frontchannel_logout_uri: `${RP}/fc`,
      frontchannel_logout_session_required: 1,
    };
    const response = await logout(f, {
      id_token_hint: await idToken(),
      post_logout_redirect_uri: `${RP}/signed-out`,
    });
    expect(response.status).toBe(200);
    const page = await response.text();
    // No front-channel iframe page: straight on to the app's post-logout URI.
    expect(page).not.toContain('<iframe');
    expect(page).toContain(`${RP}/signed-out`);
    expect(m.sendBackchannelLogoutFanout).not.toHaveBeenCalled();
    expect(m.reportLogoutNotSent).toHaveBeenCalledTimes(1);
    const [, report] = m.reportLogoutNotSent.mock.calls[0] as unknown as [
      Env,
      {
        reason: string;
        trigger: string;
        backchannelEnabled: boolean;
        sessions: Array<{ sessionId: string; backchannelClients: Array<{ client_id: string }> }>;
      },
    ];
    expect(report.reason).toBe('logout_propagation_unavailable');
    expect(report.trigger).toBe('user_logout');
    expect(report.backchannelEnabled).toBe(true);
    expect(report.sessions.map((session) => session.sessionId)).toEqual([
      COOKIE_SESSION,
      HINTED_SESSION,
    ]);
    // Back- and front-channel registrations of the app are both counted.
    expect(report.sessions[0].backchannelClients.map((client) => client.client_id)).toEqual([
      'app-1',
      'app-1',
    ]);
    expect(f.sessionClients.purgeEndedSessions).toHaveBeenCalledWith({
      tenantId: TENANT,
      sessionIds: [COOKIE_SESSION, HINTED_SESSION],
    });
  });

  it('keeps post_logout_redirect_uri validation: an unregistered URI goes to the error page', async () => {
    const f = fixture();
    const response = await logout(f, {
      id_token_hint: await idToken(),
      post_logout_redirect_uri: 'https://evil.example.test/x',
    });
    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).not.toContain('evil.example.test');
    expect(page).toContain(`${LOGIN}/error?error=unregistered_post_logout_redirect_uri`);
    // The session still ended: validation decides only where the browser goes.
    expect(f.sessionStore.invalidateSessionRpc).toHaveBeenCalledWith(COOKIE_SESSION);
  });
});

describe('the SQL the logout path runs against the tenant Core database', () => {
  it('is reads of oauth_clients only', async () => {
    const f = fixture();
    await logout(f, {
      id_token_hint: await idToken(),
      post_logout_redirect_uri: `${RP}/signed-out`,
    });
    expect(f.sql.length).toBeGreaterThan(0);
    for (const statement of f.sql) {
      expect(statement).toMatch(/^SELECT /u);
      expect(statement).toMatch(/FROM oauth_clients WHERE tenant_id = \?/u);
    }
  });
});
