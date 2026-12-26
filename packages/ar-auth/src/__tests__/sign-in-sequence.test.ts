import process from 'node:process';
const testEnvironment = (process as { env: Record<string, string | undefined> }).env;
import {
  flowAuthenticationMiddleware,
  loginRuntimeAuthenticateHandler,
} from '../flow-authentication';
import {
  loginRuntimeEmailSendHandler,
  loginRuntimeEmailVerifyHandler,
} from '../flow-email-verification';
import {
  buildRegistrationFlowEditor,
  defaultRegistrationFlowSpec,
} from '@authrim/ar-lib-core/types/registration-flow-graph';
import { logProducerFixture } from '../../../../test/helpers/log-iceberg-producer-fixture.mjs';
/**
 * The sign-in sequence the Login UI runs, through the real handlers.
 *
 * Email code:
 *   interactions/start -> email-code/send -> interactions/<id>/submit (the method selection; the
 *   completion waits) -> email-code/verify -> direct/session (the session finish, the
 *   authorization continuation deferred) -> interactions/start (resume) -> interactions/<id>/submit
 *   (the completion, now with a session) -> the authorization continuation
 *
 * External provider:
 *   interactions/start -> interactions/<id>/submit (the provider chosen; the completion waits) ->
 *   [the provider's round trip ends with a new session cookie, as the bridge and the handoff
 *   finalize leave it] -> interactions/start (resume) -> interactions/<id>/submit (the completion)
 *
 * Nothing between the browser and the stores is mocked on the authorization path: the Flow is the
 * default login Flow the core migrations seed (the method selection leads straight to the
 * completion), its tables are a real SQLite database built from those migrations, the challenge
 * store is the real ChallengeStore Durable Object (one-time consumption included) over in-memory
 * storage, and the session store, the user store and the mail delivery are small in-memory fakes.
 * The authorization challenge is stored the way authorize stores it (an SSO-off client adds
 * fresh_sign_in_after).
 *
 * The Login UI's own order is replayed: it chooses the method before the sign-in, defers the
 * authorization continuation while the interaction is open, and after the sign-in resumes the
 * interaction and submits what is left (a screen, the completion).
 */

import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Hono, type Handler } from 'hono';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { recordFlowStatementConsents } from '../login-runtime-flow';
import {
  csrfProtectionMiddleware,
  buildLoginFlowEditor,
  defaultLoginFlowSpec,
  loadTenantRegistrationPolicy,
  type FlowEditorState,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { freshInstallMigrationFiles } from './helpers/real-sql';
import { ChallengeStore } from '../../../ar-lib-core/dist/durable-objects/ChallengeStore';
import { renderPortableMigrationSql } from '../../../ar-lib-core/dist/migrations/sql-portability';

let logFixture: Awaited<ReturnType<typeof logProducerFixture>>;
const TENANT = 'default';
const ORIGIN = 'https://app.example.com';
const CLIENT_ID = 'web-client';
const EMAIL = 'user@example.com';
const INVESTIGATION_KEYRING = JSON.stringify({ current: 1, keys: { '1': 'k'.repeat(43) } });

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as {
  DatabaseSync: new (filename: string) => {
    exec(sql: string): void;
    prepare(sql: string): {
      run(...params: unknown[]): { changes: number | bigint };
      get(...params: unknown[]): unknown;
      all(...params: unknown[]): unknown[];
    };
  };
};

const world = vi.hoisted(() => {
  const stores: { db: unknown; challenges: unknown; sessionStore: unknown } = {
    db: undefined,
    challenges: undefined,
    sessionStore: undefined,
  };
  return {
    ...stores,
    sessions: new Map<string, Record<string, unknown>>(),
    mail: [] as Array<{ to: string; text: string }>,
    rateLimiter: { incrementRpc: async () => ({ allowed: true }) },
    /**
     * The next transaction or batch of the core database fails (a database that is not there just
     * then).
     */
    failNextTransaction: false,
    /** Writing an audit event fails. */
    failAudit: false,
    realHumanVerification: false,
    realRelatedOriginClient: false,
    humanProofs: [] as string[],
    noExistingUser: false,
    socialEnabled: false,
    createdUser: undefined as
      | undefined
      | { id: string; email: string; email_verified: number; created_at: string },
    registrationInputs: [] as Array<Record<string, unknown>>,
    /** Runs after each read or write of the core database; a test can hold a request there. */
    afterStatement: undefined as undefined | ((sql: string) => Promise<void>),
  };
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  const user = {
    id: 'user_existing',
    account_type: 'user',
    active: 1,
    email: 'user@example.com',
    name: 'Example User',
    email_verified: 1,
    phone_number_verified: 0,
    created_at: new Date(1_700_000_000_000).toISOString(),
    updated_at: new Date(1_700_000_000_000).toISOString(),
    last_login_at: null,
  };
  const authContext = () => ({
    coreAdapter: world.db,
    repositories: {
      passkey: { findByUserId: async () => [] },
      userCore: { findById: async (id: string) => ({ id, is_active: true }) },
      client: {
        findByClientId: async (id: string) => ({
          client_id: id,
          enabled: true,
          redirect_uris: JSON.stringify([ORIGIN + '/auth/callback/popup']),
        }),
      },
    },
  });
  return {
    ...actual,
    CanonicalRuntimeUserStore: class {
      async findById(userId: string) {
        return userId === world.createdUser?.id
          ? { ...user, ...world.createdUser }
          : userId === user.id && !world.noExistingUser
            ? user
            : null;
      }
      async findByEmail(email: string) {
        return email === world.createdUser?.email
          ? { ...user, ...world.createdUser }
          : email === user.email && !world.noExistingUser
            ? user
            : null;
      }
      async findForOtpLogin(userId: string, trustedEmail: string) {
        return userId === world.createdUser?.id
          ? { ...user, ...world.createdUser, email: trustedEmail.toLowerCase() }
          : userId === user.id && !world.noExistingUser
            ? { ...user, email: trustedEmail.toLowerCase() }
            : null;
      }
      async findAccountAuthenticationState(userId: string) {
        return { userId, accountType: 'user', lifecycle: 'active', sourceVersionMs: 1_000 };
      }
      async syncUser(input: { userId: string; email: string }) {
        world.createdUser = {
          id: input.userId,
          email: input.email,
          email_verified: 0,
          created_at: new Date().toISOString(),
        };
        // The account row the real writer creates on the core database: writes for the account
        // (its group-input boundary) are made only for a live account.
        const now = Date.now();
        await (world.db as DatabaseAdapter).execute(
          `INSERT INTO identity_accounts (id, tenant_id, user_id, account_type, lifecycle_state,
             registration_state, directory_publication_state, created_at, updated_at)
           SELECT ?, ?, ?, 'user', 'active', 'registered', 'active', ?, ?
            WHERE NOT EXISTS (SELECT 1 FROM identity_accounts WHERE id = ?)`,
          [`account:${input.userId}`, TENANT, input.userId, now, now, `account:${input.userId}`]
        );
      }
      async updateProfileFields(_userId: string, values: { email?: string }) {
        if (world.createdUser && values.email) world.createdUser.email = values.email;
        return true;
      }
      async markEmailVerified() {
        if (world.createdUser) world.createdUser.email_verified = 1;
        return true;
      }
      async markEmailVerifiedAndTouchLastLogin() {
        if (world.createdUser) world.createdUser.email_verified = 1;
        return true;
      }
      async touchLastLogin() {
        return true;
      }
    },
    assertGuestCredentialAuthenticationAllowed: vi.fn(async () => undefined),
    ensureAccountAuthenticationState: vi.fn(async (_env, _tenant, _user, loader) => loader()),
    getTenantIdFromContext: vi.fn(() => TENANT),
    getDefaultTenantId: vi.fn(() => TENANT),
    getTenantSettingsDocument: vi.fn(async () => null),
    resolveTenantFromEmailDomain: vi.fn(async () => null),
    getClient: vi.fn(async (_env, tenantId: string, clientId: string) => {
      const client = {
        client_id: CLIENT_ID,
        application_type: 'web',
        allowed_redirect_origins: [ORIGIN],
      };
      if (!world.realRelatedOriginClient) return client;
      const row = await (world.db as DatabaseAdapter).queryOne<{
        enabled: number;
        webauthn_related_origins: string | null;
      }>(
        'SELECT enabled,webauthn_related_origins FROM oauth_clients WHERE tenant_id=? AND client_id=?',
        [tenantId, clientId]
      );
      if (!row || !row.enabled) return null;
      return {
        ...client,
        webauthn_related_origins: row.webauthn_related_origins
          ? (JSON.parse(row.webauthn_related_origins) as string[])
          : [],
      };
    }),
    getWebOriginRegistry: vi.fn(async () => ({
      origins: [{ origin: ORIGIN, handoff_allowed: true }],
    })),
    createAuthContextFromHono: vi.fn(authContext),
    createAccountAuthContextFromHono: vi.fn(authContext),
    // The account's data is this one database: there is no routing to resolve.
    resolveAccountDataContextFromHono: vi.fn(async () => undefined),
    resolveAccountCoreDataContext: vi.fn(async () => ({ coreDb: world.db })),
    createPIIContextFromHono: vi.fn(() => ({ piiRepositories: { userPII: {} } })),
    hasPIIDatabase: vi.fn(() => true),
    getFeatureFlag: vi.fn(
      (_key: string, env: { ENABLE_LOGIN_RUNTIME_FLOW?: string }) =>
        env.ENABLE_LOGIN_RUNTIME_FLOW === 'true'
    ),
    getChallengeStoreByChallengeId: vi.fn(async () => world.challenges),
    getChallengeStoreByUserId: vi.fn(async () => world.challenges),
    isShardedSessionId: vi.fn((id: string) => /^\d+_session_/.test(id)),
    getSessionStoreBySessionId: vi.fn(() => ({ stub: world.sessionStore })),
    getSessionStoreForNewSession: vi.fn(async () => ({
      stub: world.sessionStore,
      sessionId: `0_session_${crypto.randomUUID()}`,
      resolution: {},
      instanceName: 'session-store',
    })),
    generateBrowserState: vi.fn(async () => 'browser-state'),
    getRequiredPluginContext: vi.fn(() => ({
      registry: { getNotifier: () => ({ send: async () => ({ success: true }) }) },
    })),
    produceNotificationDelivery: vi.fn(
      async (
        _env,
        input: {
          payload: { to: string; body?: string; metadata?: { textBody?: string } };
        }
      ) => {
        world.mail.push({
          to: input.payload.to,
          text: input.payload.metadata?.textBody ?? input.payload.body ?? '',
        });
        return { reference: {}, bindingRef: 'TDB_SHARED_CORE', delivery: 'delivered' };
      }
    ),
    publishEvent: vi.fn(async () => undefined),
    getLogger: vi.fn(() => ({
      module: () => ({ warn: vi.fn(), error: vi.fn(), info: vi.fn(), debug: vi.fn() }),
    })),
  };
});

vi.mock('../registration-field-utils', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../registration-field-utils')>()),
  buildCanonicalProfileRuntimeUserFields: () => ({ piiFields: {}, sensitiveValues: {} }),
  validateRegistrationFieldSubmissionFromEnv: vi.fn(
    async (_env: unknown, _tenant: string, input: Record<string, unknown>) => {
      world.registrationInputs.push(input);
      return { ok: true, values: input };
    }
  ),
  persistRegistrationFieldValuesFromEnv: vi.fn(async () => undefined),
}));

vi.mock('../human-verification', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../human-verification')>();
  return {
    ...actual,
    verifyHumanVerificationForAction: vi.fn(
      async (...args: Parameters<typeof actual.verifyHumanVerificationForAction>) =>
        world.realHumanVerification ? actual.verifyHumanVerificationForAction(...args) : null
    ),
  };
});

// ---------------------------------------------------------------------------------------------
// Stores
// ---------------------------------------------------------------------------------------------

function memoryDurableObjectState() {
  const storage = new Map<string, unknown>();
  return {
    storage: {
      get: async (key: string) => storage.get(key),
      put: async (key: string, value: unknown) => void storage.set(key, value),
      delete: async (key: string) => storage.delete(key),
      list: async () => new Map(storage),
      getAlarm: async () => null,
      setAlarm: async () => undefined,
    },
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
  };
}

function createSessionStore() {
  return {
    async createSessionRpc(
      sessionId: string,
      userId: string,
      ttlSeconds: number,
      data: Record<string, unknown> | undefined,
      tenantId: string
    ) {
      const session = {
        id: sessionId,
        tenantId,
        userId,
        createdAt: Date.now(),
        expiresAt: Date.now() + ttlSeconds * 1000,
        data,
      };
      world.sessions.set(sessionId, session);
      return session;
    },
    async getSessionRpc(sessionId: string) {
      return world.sessions.get(sessionId) ?? null;
    },
    async updateSessionDataRpc(sessionId: string, updates: Record<string, unknown>) {
      const session = world.sessions.get(sessionId);
      if (!session) return null;
      session.data = { ...(session.data as Record<string, unknown>), ...updates };
      return session;
    },
    async invalidateSessionRpc(sessionId: string) {
      world.sessions.delete(sessionId);
    },
  };
}

function createCoreDatabase(): DatabaseAdapter {
  const db = new DatabaseSync(':memory:');
  const folder = path.resolve(__dirname, '../../../../migrations/core/d1');
  for (const file of freshInstallMigrationFiles('core')) {
    db.exec(renderPortableMigrationSql(readFileSync(path.join(folder, file), 'utf8'), 'sqlite'));
  }
  const bind = (params: unknown[] = []) =>
    params.map((value) =>
      value === undefined ? null : typeof value === 'boolean' ? +value : value
    );
  const adapter = {
    query: async (sql: string, params?: unknown[]) => db.prepare(sql).all(...bind(params)),
    queryOne: async (sql: string, params?: unknown[]) => {
      const row = db.prepare(sql).get(...bind(params)) ?? null;
      if (world.afterStatement) await world.afterStatement(sql);
      return row;
    },
    execute: async (sql: string, params?: unknown[]) => {
      const result = {
        success: true,
        rowsAffected: Number(db.prepare(sql).run(...bind(params)).changes),
      };
      if (world.afterStatement) await world.afterStatement(sql);
      return result;
    },
    transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      if (world.failNextTransaction) {
        world.failNextTransaction = false;
        throw new Error('database unavailable');
      }
      return fn(adapter);
    },
    // All the statements or none, as a D1 batch.
    batch: async (statements: Array<{ sql: string; params?: unknown[] }>) => {
      if (world.failNextTransaction) {
        world.failNextTransaction = false;
        throw new Error('database unavailable');
      }
      db.exec('BEGIN');
      try {
        const results = statements.map((s) => ({
          success: true,
          rowsAffected: Number(db.prepare(s.sql).run(...bind(s.params)).changes),
        }));
        db.exec('COMMIT');
        if (world.afterStatement) {
          for (const s of statements) {
            if (world.afterStatement) await world.afterStatement(s.sql);
          }
        }
        return results;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
    },
    isHealthy: async () => true,
    // D1 is the backend whose atomic statement-consent writes (a batch) this database serves.
    getType: () => 'd1',
    close: async () => undefined,
  };
  return adapter as unknown as DatabaseAdapter;
}

// ---------------------------------------------------------------------------------------------
// The browser
// ---------------------------------------------------------------------------------------------

type Json = Record<string, unknown>;

function createEnv(): Env {
  const replay = new Set<string>();
  return {
    AUTH_RUNTIME_PORTS: {
      authorizationCodes: { store: async () => undefined },
      replayGuard: {
        record: async ({ key }: { key: string }) => {
          if (replay.has(key)) return 'replayed';
          replay.add(key);
          return 'recorded';
        },
      },
    },
    ...logFixture.env,
    ISSUER_URL: 'https://issuer.example.com',
    OTP_HMAC_SECRET: 'otp-test-secret',
    ALLOWED_ORIGINS: ORIGIN,
    ENABLE_LOGIN_RUNTIME_FLOW: 'true',
    FLOW_RUNTIME_HMAC_SECRET: 'flow-runtime-secret',
    INVESTIGATION_SUBJECT_HMAC_KEYRING: INVESTIGATION_KEYRING,
    AUTHRIM_CONFIG: { get: async () => null },
    AUTHRIM_ENVIRONMENT_NAME: 'test',
    PLUGIN_RUNNER: {
      runHumanVerification: async (input: { responseToken: string }) => {
        world.humanProofs.push(input.responseToken);
        return {
          decision: input.responseToken.startsWith('proof-') ? 'allow' : 'deny',
          reasonCode: 'test-provider',
        };
      },
    },
    SETTINGS: {
      get: async (key: string) =>
        key === `settings:tenant:${TENANT}:authentication-methods`
          ? JSON.stringify({
              ...(world.socialEnabled
                ? {
                    'authentication-methods.external_provider_usage': [
                      { id: 'facebook', loginEnabled: true, signupEnabled: true },
                    ],
                  }
                : {}),
              'authentication-methods.email_otp.login_enabled': true,
              'authentication-methods.email_otp.signup_enabled': true,
              'authentication-methods.email_otp.reauth_enabled': true,
              ...(world.realHumanVerification
                ? {
                    'authentication-methods.human_verification.provider':
                      'human-verification-cloudflare-turnstile',
                    'authentication-methods.human_verification.login_enabled': true,
                    'authentication-methods.human_verification.signup_enabled': true,
                  }
                : {}),
            })
          : world.realHumanVerification &&
              key === `plugins:enabled:human-verification-cloudflare-turnstile:tenant:${TENANT}`
            ? 'true'
            : null,
      put: async () => undefined,
      delete: async () => undefined,
    },
    RATE_LIMITER: { idFromName: () => 'rate-limit', get: () => world.rateLimiter },
    AUTH_CODE_STORE: {
      idFromName: () => 'auth-code',
      get: () => ({ storeCodeRpc: async () => undefined }),
    },
  } as unknown as Env;
}

async function s256(verifier: string): Promise<string> {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier));
  return btoa(String.fromCharCode(...new Uint8Array(hash)))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '');
}

class Browser {
  cookies = new Map<string, string>();
  flowAuthorization?: string;
  readonly env = createEnv();
  private readonly app = new Hono<{ Bindings: Env; Variables: { tenantId: string } }>();
  /** Calls made, in order, as "METHOD /path -> status". */
  readonly calls: string[] = [];
  private readonly background: Array<Promise<unknown>> = [];

  constructor(
    handlers: typeof import('../login-runtime-flow'),
    direct: typeof import('../direct-auth'),
    withCsrf = false
  ) {
    if (withCsrf || world.realRelatedOriginClient) {
      this.app.use('*', async (c, next) => {
        c.set('tenantId', TENANT);
        await next();
      });
    }
    if (withCsrf) {
      this.app.use('/api/v1/login/interactions/*', csrfProtectionMiddleware());
      this.app.use('/api/v1/auth/direct/*', csrfProtectionMiddleware());
      this.app.use('/handoff/*', csrfProtectionMiddleware());
    }
    this.app.use('/api/v1/login/interactions/*', flowAuthenticationMiddleware);
    this.app.post(
      '/api/v1/login/interactions/:interaction_id/authenticate',
      loginRuntimeAuthenticateHandler
    );
    this.app.post(
      '/api/v1/login/interactions/:interaction_id/email-verification/send',
      loginRuntimeEmailSendHandler
    );
    this.app.post(
      '/api/v1/login/interactions/:interaction_id/email-verification/verify',
      loginRuntimeEmailVerifyHandler
    );
    this.app.post('/api/v1/login/interactions/start', handlers.loginRuntimeInteractionStartHandler);
    this.app.post(
      '/api/v1/login/interactions/:interaction_id/submit',
      handlers.loginRuntimeInteractionSubmitHandler
    );
    this.app.post(
      '/api/v1/login/interactions/:interaction_id/back',
      handlers.loginRuntimeInteractionBackHandler
    );
    this.app.post(
      '/api/v1/login/interactions/:interaction_id/cancel',
      handlers.loginRuntimeInteractionCancelHandler
    );
    this.app.post('/api/v1/auth/direct/passkey/login/start', direct.directPasskeyLoginStartHandler);
    this.app.post(
      '/api/v1/auth/direct/passkey/login/finish',
      direct.directPasskeyLoginFinishHandler
    );
    this.app.post(
      '/api/v1/auth/direct/passkey/signup/finish',
      direct.directPasskeySignupFinishHandler
    );
    this.app.post(
      '/api/v1/auth/direct/passkey/signup/start',
      direct.directPasskeySignupStartHandler
    );
    this.app.post('/api/v1/auth/direct/email-code/send', direct.directEmailCodeSendHandler);
    this.app.post('/api/v1/auth/direct/email-code/verify', direct.directEmailCodeVerifyHandler);
    this.app.post('/api/v1/auth/direct/session', direct.directSessionCreateHandler);
    this.app.get('/api/v1/auth/direct/session', direct.directSessionHandler);
    this.app.post('/api/v1/auth/direct/logout', direct.directLogoutHandler);
    this.app.post('/handoff/verify', async (c) => {
      const modulePath = path.resolve(__dirname, '../../../ar-bridge/src/handlers/handoff.ts');
      const { handleHandoffVerify } = (await import(modulePath)) as {
        handleHandoffVerify: (context: typeof c) => Promise<Response>;
      };
      return handleHandoffVerify(c);
    });
    this.app.post('/handoff/finalize', async (c) => {
      const modulePath = path.resolve(__dirname, '../../../ar-bridge/src/handlers/handoff.ts');
      const { handleHandoffFinalize } = (await import(modulePath)) as {
        handleHandoffFinalize: (context: typeof c) => Promise<Response>;
      };
      return handleHandoffFinalize(c);
    });
  }

  async request(request: Request): Promise<Response> {
    const response = await this.app.fetch(request, this.env, {
      waitUntil: (promise: Promise<unknown>) => void this.background.push(promise),
      passThroughOnException: () => undefined,
      props: {},
    });
    await Promise.allSettled(this.background.splice(0));
    this.calls.push(`${request.method} ${new URL(request.url).pathname} -> ${response.status}`);
    return response;
  }

  async post(
    pathname: string,
    body: Json,
    extraHeaders: Record<string, string> = {}
  ): Promise<{ status: number; json: Json; headers: Headers }> {
    const response = await this.app.request(
      `${ORIGIN}${pathname}`,
      {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: ORIGIN,
          Host: 'app.example.com',
          'User-Agent': 'Vitest',
          ...(this.flowAuthorization
            ? { 'X-Authrim-Flow-Authorization': this.flowAuthorization }
            : {}),
          ...extraHeaders,
          ...(this.cookies.size
            ? {
                Cookie: [...this.cookies].map(([name, value]) => `${name}=${value}`).join('; '),
              }
            : {}),
        },
        body: JSON.stringify(body),
      },
      this.env,
      {
        waitUntil: (promise: Promise<unknown>) => void this.background.push(promise),
        passThroughOnException: () => undefined,
        props: {},
      }
    );
    await Promise.allSettled(this.background.splice(0));
    for (const header of response.headers.getSetCookie()) {
      const [pair] = header.split(';');
      const [name, ...rest] = pair.split('=');
      this.cookies.set(name.trim(), rest.join('='));
    }
    const json = (await response.json().catch(() => ({}))) as Json;
    this.calls.push(
      `POST ${pathname.replace(/interactions\/[^/]+\//, 'interactions/<id>/')} -> ${response.status}`
    );
    return { status: response.status, json, headers: response.headers };
  }

  get sessionCookie(): string | undefined {
    return this.cookies.get('authrim_session');
  }
}

/** What authorize stores for a request that needs a sign-in (and, for an SSO-off client, a new one). */
async function storeAuthorizationChallenge(options: {
  kind: 'login' | 'reauth';
  freshAfter?: number;
  clientId?: string;
  /** More of what authorize recorded for the request (prompt, ...). */
  extra?: Record<string, unknown>;
  /** The issuer authorize recorded (the continuation is an address on it). */
  issuer?: string;
}): Promise<string> {
  const id = `authz_${crypto.randomUUID()}`;
  await (world.challenges as ChallengeStore).storeChallengeRpc({
    id,
    tenantId: TENANT,
    type: options.kind,
    userId: 'anonymous',
    challenge: id,
    ttl: 600,
    metadata: {
      client_id: options.clientId ?? CLIENT_ID,
      ...(options.issuer ? { issuer: options.issuer } : {}),
      redirect_uri: 'https://rp.example.com/callback',
      scope: 'openid profile',
      state: 'state_1',
      nonce: 'nonce_1',
      response_type: 'code',
      ...options.extra,
      ...(options.kind === 'login' && options.freshAfter !== undefined
        ? { fresh_sign_in_after: options.freshAfter }
        : {}),
      ...(options.kind === 'reauth'
        ? {
            reauth_issued_at: options.freshAfter ?? Date.now(),
            sessionUserId: 'user_existing',
            purpose: 'reauth',
          }
        : {}),
    },
  });
  return id;
}

/** A session the browser already holds: made before `ageMs` ago, by `method`. */
function existingSession(ageMs: number, method = 'email_code', userId = 'user_existing'): string {
  const provenAt = Date.now() - ageMs;
  const id = `0_session_existing_${crypto.randomUUID()}`;
  world.sessions.set(id, {
    id,
    tenantId: TENANT,
    userId,
    createdAt: provenAt,
    expiresAt: Date.now() + 3_600_000,
    data: {
      amr: [method],
      authTime: Math.floor(provenAt / 1000),
      proven_at: provenAt,
    },
  });
  return id;
}

interface FlowSpec {
  id: string;
  kind: 'login' | 'registration';
  /** The steps after the entry and the session check, in the runtime contract's form. */
  steps: Array<Record<string, unknown>>;
  /** Editor edges as [source, handle, target]. */
  edges: Array<[string, string, string]>;
}

const OIDC_COMPLETION = {
  id: 'complete:step',
  source_node_id: 'complete',
  component: 'completion',
  render: true,
  config: {
    completion_block: {
      id: 'oidc-authorization-completion',
      protocol: 'oidc',
      purpose: 'authorization',
      role: 'output',
    },
  },
};
const AUTH_STEP = {
  id: 'auth:step',
  source_node_id: 'auth',
  component: 'authentication_method_selector',
  render: true,
};

/** Install the definition at the actual authentication surface used by this fixture. */
async function installFlow(clientId: string, spec: FlowSpec) {
  const runtime = {
    flow_kind: spec.kind,
    flow_id: spec.id,
    ui: {
      steps: [
        {
          id: 'request:step',
          source_node_id: 'request',
          component: 'interaction_context',
          render: false,
        },
        {
          id: 'session-check:step',
          source_node_id: 'session-check',
          component: 'session_check',
          render: false,
        },
        ...spec.steps,
      ],
    },
  };
  const nodeIds = ['request', 'session-check', ...spec.steps.map((step) => step.source_node_id)];
  const editor = {
    nodes: nodeIds.map((id) => ({ id, type: id === 'complete' ? 'complete' : 'step' })),
    edges: [
      ['request', 'next', 'session-check'],
      ['session-check', 'continue', 'complete'],
      ['session-check', 'authenticate', 'auth'],
      ...spec.edges,
    ].map(([source, handle, target]) => ({
      id: `${source}:${handle}->${target}`,
      source,
      source_handle: handle,
      target,
    })),
  };
  const db = world.db as DatabaseAdapter;
  const { isManagedLoginUiClient } = await import('@authrim/ar-lib-core');
  const hosted = await isManagedLoginUiClient(db, TENANT, CLIENT_ID);
  const now = Math.floor(Date.now() / 1000);
  await db.execute(
    `INSERT INTO flows (id, tenant_id, profile_id, name, graph_definition, created_at, updated_at,
                        kind, status, published_version_id)
     VALUES (?, ?, 'human-basic', ?, '{}', ?, ?, ?, 'published', ?)`,
    [spec.id, TENANT, spec.id, now, now, spec.kind, `${spec.id}-v1`]
  );
  await db.execute(
    `INSERT INTO flow_versions (id, tenant_id, flow_id, version_number, schema_version,
                                runtime_snapshot_json, editor_snapshot_json,
                                validation_result_json, published_at, created_at)
     VALUES (?, ?, ?, 1, 'authrim.login_ui.contract.v1', ?, ?,
             '{"valid":true,"errors":[],"warnings":[],"issues":[]}', ?, ?)`,
    [`${spec.id}-v1`, TENANT, spec.id, JSON.stringify(runtime), JSON.stringify(editor), now, now]
  );
  await db.execute(
    hosted
      ? "DELETE FROM flow_assignments WHERE tenant_id = ? AND target_type = 'tenant' AND target_id IS NULL AND flow_kind = ?"
      : "DELETE FROM flow_assignments WHERE tenant_id = ? AND target_type = 'oidc_client' AND target_id = ? AND flow_kind = ?",
    hosted ? [TENANT, spec.kind] : [TENANT, clientId, spec.kind]
  );
  await db.execute(
    `INSERT INTO flow_assignments (id, tenant_id, target_type, target_id, flow_kind, flow_id,
                                   enabled, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [
      `assign-${spec.id}`,
      TENANT,
      hosted ? 'tenant' : 'oidc_client',
      hosted ? null : clientId,
      spec.kind,
      spec.id,
      now,
      now,
    ]
  );
}

/** A consent statement with a current version and a localization, to put on a method selection. */
async function installLoginConsentStatement() {
  const db = world.db as DatabaseAdapter;
  const now = Math.floor(Date.now() / 1000);
  await db.execute(
    `INSERT INTO consent_statements (id, tenant_id, slug, category, created_at, updated_at)
     VALUES ('statement_terms', ?, 'terms_of_service', 'terms_of_service', ?, ?)`,
    [TENANT, now, now]
  );
  await db.execute(
    `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, effective_at,
                                             is_current, status, localizations_json, created_at, updated_at)
     VALUES ('version_terms_1', ?, 'statement_terms', '20260701', ?, 1, 'active', ?, ?, ?)`,
    [
      TENANT,
      now,
      JSON.stringify({
        en: {
          title: 'Terms',
          description: '',
          document_url: 'https://example.com/tos',
        },
      }),
      now,
      now,
    ]
  );
}

/** What a step that asks for the terms lists in its config. */
const TERMS_REQUIRED = { statements: [{ statement_id: 'statement_terms', required: true }] };

const TWO_STEP_FLOW: FlowSpec = {
  id: 'flow-two-step',
  kind: 'login',
  steps: [
    AUTH_STEP,
    {
      id: 'welcome:step',
      source_node_id: 'welcome',
      component: 'screen',
      render: true,
      config: {},
    },
    OIDC_COMPLETION,
  ],
  edges: [
    ['auth', 'mail_otp', 'welcome'],
    ['auth', 'facebook', 'welcome'],
    ['welcome', 'submitted', 'complete'],
  ],
};
const CONSENT_FLOW: FlowSpec = {
  id: 'flow-consent-selector',
  kind: 'login',
  steps: [
    {
      ...AUTH_STEP,
      config: TERMS_REQUIRED,
    },
    OIDC_COMPLETION,
  ],
  edges: [
    ['auth', 'mail_otp', 'complete'],
    ['auth', 'facebook', 'complete'],
  ],
};

interface Response_ {
  status: number;
  json: Json;
  headers?: Headers;
}
const stepsOf = (json: Json) =>
  (
    json.contract as {
      ui: {
        steps: Array<{
          id: string;
          component: string;
          source_node_id: string;
          config?: Record<string, unknown>;
          content?: Record<string, unknown>;
        }>;
      };
    }
  ).ui.steps;
const redirectOf = (json: Json | undefined) => {
  const redirect = json?.redirect_url as string | undefined;
  return redirect && /_confirmation_challenge=/.test(redirect) ? redirect : undefined;
};

interface SignIn {
  start: Response_;
  interactionId: string;
  selection: Response_;
  /** The sign-in call (the session finish for an email code); none for a provider. */
  finish?: Response_;
  /** What the browser submits after the sign-in until the Flow is complete. */
  steps: Response_[];
  final?: Response_;
  /** The authorization continuation the Flow ended with. */
  continuation?: string;
}

async function startFlow(
  browser: Browser,
  options: {
    flowKind?: string;
    oidcClientId?: string;
    challengeId?: string;
    saml?: boolean;
    viaLoginUI?: boolean;
  }
): Promise<{ start: Response_; interaction: { id: string; state: string } }> {
  let start: Response_ | undefined;
  const { isManagedLoginUiClient } = await import('@authrim/ar-lib-core');
  const managed = await isManagedLoginUiClient(world.db as DatabaseAdapter, TENANT, CLIENT_ID);
  if (!options.saml && (options.viaLoginUI || managed)) {
    const driverPath = path.resolve(
      __dirname,
      '../../../ar-login-ui/src/lib/server/lite/flow-driver.ts'
    );
    const { startLiteLoginFlow } = (await import(driverPath)) as {
      startLiteLoginFlow: (
        backend: unknown,
        target: unknown,
        locale: string,
        kind: string
      ) => Promise<{ ok: boolean }>;
    };
    const view = await startLiteLoginFlow(
      {
        request: async (route: string, init: { json: Json }) => {
          start = await browser.post(route, init.json);
          return { status: start.status, json: start.json };
        },
      },
      {
        clientId: options.oidcClientId ?? CLIENT_ID,
        authorizationChallengeId: options.challengeId,
      },
      'en',
      options.flowKind ?? 'login'
    );
    expect(view.ok).toBe(true);
  } else {
    start = await browser.post('/api/v1/login/interactions/start', {
      flow_kind: options.flowKind ?? 'login',
      ...(options.saml
        ? {
            saml_sp_id: 'sp_1',
            saml_request_id: 'req_1',
            saml_sp_entity_id: 'https://sp.example.com',
          }
        : { client_id: options.oidcClientId ?? CLIENT_ID }),
      ...(options.challengeId ? { authorization_challenge_id: options.challengeId } : {}),
    });
  }
  if (!start) throw new Error('The Login UI did not call the Flow backend');
  expect(start.status, JSON.stringify(start.json)).toBe(200);
  return { start, interaction: start.json.interaction as { id: string; state: string } };
}

/** The method is chosen on the interaction's current step (the selector). */
async function selectMethod(
  browser: Browser,
  start: Response_,
  handle: string,
  input?: Json
): Promise<Response_> {
  const interaction = start.json.interaction as { id: string; current_step_id: string };
  const step = stepsOf(start.json).find(
    (candidate) => candidate.id === interaction.current_step_id
  );
  expect(step?.component).toMatch(/method_selector$/);
  return browser.post(`/api/v1/login/interactions/${interaction.id}/submit`, {
    step_id: step?.id,
    node_id: step?.source_node_id,
    selected_handle: handle,
    contract_hash: start.json.contract_hash,
    signature: start.json.signature,
    ...(input ? { input } : {}),
  });
}

/**
 * After the sign-in, the Login UI resumes the interaction and submits each step it is left with (a
 * screen, then the completion) until the Flow is complete.
 */
async function resumeAndComplete(
  browser: Browser,
  start: Response_,
  interactionId: string
): Promise<{ steps: Response_[]; final?: Response_; continuation?: string }> {
  return completeResumed(
    browser,
    start,
    interactionId,
    await resume(browser, start, interactionId)
  );
}

/** Resumes the interaction, the way the Login UI does when the browser comes back to it. */
async function resume(browser: Browser, start: Response_, interactionId: string) {
  const flow: Response_ = await browser.post('/api/v1/login/interactions/start', {
    resume_interaction_id: interactionId,
    contract_hash: start.json.contract_hash,
    signature: start.json.signature,
  });
  expect(flow.status).toBe(200);
  return flow;
}

/** Submits what is left of a resumed interaction (a screen, the completion). */
async function completeResumed(
  browser: Browser,
  start: Response_,
  interactionId: string,
  resumed: Response_
): Promise<{ steps: Response_[]; final?: Response_; continuation?: string }> {
  let flow = resumed;
  const steps: Response_[] = [];
  let current = (flow.json.interaction as { current_step_id: string | null }).current_step_id;
  for (let guard = 0; guard < 5 && current; guard += 1) {
    const step = stepsOf(flow.json).find((candidate) => candidate.id === current);
    if (!step) break;
    const helperPath = path.resolve(
      __dirname,
      '../../../ar-login-ui/src/lib/authrim/flow-runtime-steps.ts'
    );
    const { runtimeAutoSubmitHandle } = (await import(helperPath)) as {
      runtimeAutoSubmitHandle: (step: unknown) => string | null | undefined;
    };
    const automatic = runtimeAutoSubmitHandle(step);
    const submitted = await browser.post(`/api/v1/login/interactions/${interactionId}/submit`, {
      step_id: step.id,
      node_id: step.source_node_id,
      selected_handle:
        step.component === 'email_verification'
          ? 'verified'
          : automatic === null
            ? 'submitted'
            : automatic,
      contract_hash: start.json.contract_hash,
      signature: start.json.signature,
    });
    steps.push(submitted);
    if (submitted.status !== 200 || submitted.json.completed === true) {
      return {
        steps,
        final: submitted,
        continuation: redirectOf(submitted.json.output as Json | undefined),
      };
    }
    current = (submitted.json.interaction as { current_step_id: string | null }).current_step_id;
    flow = { status: 200, json: { ...flow.json, interaction: submitted.json.interaction } };
  }
  return { steps };
}

/**
 * The browser signs in by email code the way the Login UI does: start, send, choose the method,
 * verify, finish the session (the authorization continuation deferred while the interaction is
 * open), resume and submit what is left.
 */
async function signInByEmailCode(
  browser: Browser,
  options: {
    flowKind?: string;
    challengeId?: string;
    oidcClientId?: string;
    saml?: boolean;
    selectionInput?: Json;
    viaLoginUI?: boolean;
  }
): Promise<SignIn> {
  const { start, interaction } = await startFlow(browser, options);
  let credentialClientId = CLIENT_ID;
  if (options.viaLoginUI) {
    const modulePath = path.resolve(
      __dirname,
      '../../../ar-login-ui/src/lib/server/lite/email-code.ts'
    );
    const { loginUiClientId } = (await import(modulePath)) as { loginUiClientId(): string };
    credentialClientId = loginUiClientId();
    await (world.db as DatabaseAdapter).execute(
      `UPDATE oauth_clients SET client_name='RP service' WHERE tenant_id=? AND client_name='Login UI'`,
      [TENANT]
    );
    await (world.db as DatabaseAdapter).execute(
      `INSERT OR REPLACE INTO oauth_clients (client_id,tenant_id,client_name,description,is_trusted,token_endpoint_auth_method,browser_public_client_mode,redirect_uris,grant_types,response_types,created_at,updated_at)
       VALUES (?,?,'Login UI','System-managed public OAuth client used by the built-in Authrim Login UI.',TRUE,'none','cookie_fallback','[]','["authorization_code"]','["code"]',1,1)`,
      [credentialClientId, TENANT]
    );
  }
  const verifier = `verifier-${crypto.randomUUID()}`;
  const send = await browser.post('/api/v1/auth/direct/email-code/send', {
    client_id: credentialClientId,
    email: EMAIL,
    code_challenge: await s256(verifier),
    code_challenge_method: 'S256',
    channel: 'browser',
    scope: 'openid email',
    ...(options.challengeId ? { authorization_challenge_id: options.challengeId } : {}),
    runtime_interaction_id: interaction.id,
  });
  expect(send.status).toBe(200);
  const code = world.mail.at(-1)?.text.match(/\b(\d{6})\b/)?.[1];
  expect(code).toBeDefined();

  const selection = await selectMethod(browser, start, 'mail_otp', options.selectionInput);
  const result: SignIn = { start, interactionId: interaction.id, selection, steps: [] };
  if (selection.status !== 200) return result;
  // The Flow waits at its completion (or a step before it): the interaction is carried to the
  // verification page and resumed after the code.
  expect(selection.json.completed).toBe(false);

  const verify = await browser.post('/api/v1/auth/direct/email-code/verify', {
    attempt_id: send.json.attempt_id,
    code: code,
    code_verifier: verifier,
    channel: 'browser',
  });
  expect(verify.status).toBe(200);
  const { isManagedLoginUiClient } = await import('@authrim/ar-lib-core');
  const managed = await isManagedLoginUiClient(
    world.db as DatabaseAdapter,
    TENANT,
    credentialClientId
  );
  if (managed) {
    result.finish = await browser.post('/api/v1/auth/direct/session', {
      direct_auth_artifact: verify.json.direct_auth_artifact,
      client_id: credentialClientId,
      code_verifier: verifier,
      channel: 'browser',
      ...(options.challengeId ? { authorization_challenge_id: options.challengeId } : {}),
      defer_authorization_continuation: true,
    });
    expect(result.finish.status, JSON.stringify(result.finish.json)).toBe(200);
    Object.assign(result, await resumeAndComplete(browser, start, interaction.id));
  } else {
    result.finish = await browser.post(
      `/api/v1/login/interactions/${interaction.id}/authenticate`,
      {
        direct_auth_artifact: verify.json.direct_auth_artifact,
        client_id: credentialClientId,
        code_verifier: verifier,
        channel: 'browser',
        contract_hash: start.json.contract_hash,
        signature: start.json.signature,
      }
    );
    expect(result.finish.status, JSON.stringify(result.finish.json)).toBe(200);
    expect(result.finish.json).not.toHaveProperty('session_id');
    expect(result.finish.headers?.get('set-cookie')).toBeNull();
    browser.flowAuthorization = result.finish.json.flow_authorization as string;
    Object.assign(result, await resumeAndComplete(browser, start, interaction.id));
    expect(
      result.final?.json.authentication,
      JSON.stringify({ final: result.final?.json, steps: result.steps.map((x) => x.json) })
    ).toBeDefined();
    const final = result.final?.json.authentication as { direct_auth_artifact: string };
    browser.flowAuthorization = undefined;
    result.finish = await browser.post('/api/v1/auth/direct/session', {
      direct_auth_artifact: final.direct_auth_artifact,
      client_id: credentialClientId,
      code_verifier: verifier,
      channel: 'browser',
      defer_authorization_continuation: true,
    });
    expect(result.finish.status, JSON.stringify(result.finish.json)).toBe(200);
  }
  return result;
}

/**
 * The browser signs in through an external provider: the provider is chosen, the browser leaves
 * (the bridge's callback and the handoff finalize end with a new session cookie), then returns to
 * resume the interaction.
 */
async function signInByProvider(
  browser: Browser,
  options: {
    challengeId?: string;
    oidcClientId?: string;
    /** What the provider's login recorded in the session it gave (no proof time of its own). */
    sessionData?: Record<string, unknown>;
    selectionInput?: Json;
    viaLoginUI?: boolean;
  }
): Promise<SignIn> {
  // This provider is explicitly enabled for these sign-in scenarios.
  world.socialEnabled = true;
  const { start, interaction } = await startFlow(browser, options);
  const selection = await selectMethod(browser, start, 'facebook', options.selectionInput);
  const result: SignIn = { start, interactionId: interaction.id, selection, steps: [] };
  expect(selection.status).toBe(200);
  expect(selection.json.completed).toBe(false);

  const sessionId = `0_session_external_${crypto.randomUUID()}`;
  world.sessions.set(sessionId, {
    id: sessionId,
    tenantId: TENANT,
    userId: 'user_existing',
    createdAt: Date.now(),
    expiresAt: Date.now() + 3_600_000,
    data: { amr: ['external_idp'], ...options.sessionData },
  });
  browser.cookies.set('authrim_session', sessionId);
  Object.assign(result, await resumeAndComplete(browser, start, interaction.id));
  return result;
}

describe('sign-in sequences through the real handlers', () => {
  let runtimeHandlers: typeof import('../login-runtime-flow');
  let directHandlers: typeof import('../direct-auth');

  beforeAll(async () => {
    runtimeHandlers = await import('../login-runtime-flow');
    directHandlers = await import('../direct-auth');
  }, 30_000);

  beforeEach(async () => {
    logFixture = await logProducerFixture('scheduled', { tenantId: TENANT, separateAdmin: true });
    const writer = logFixture.env.LOG_ARCHIVE_WRITER!,
      write = writer.writeRecords.bind(writer);
    writer.writeRecords = async (...args) => {
      if (world.failAudit) throw new Error('audit store unavailable');
      return write(...args);
    };
    world.db = createCoreDatabase();
    for (const clientId of [CLIENT_ID]) {
      await (world.db as DatabaseAdapter).execute(
        `INSERT INTO oauth_clients (client_id,tenant_id,client_name,description,is_trusted,token_endpoint_auth_method,browser_public_client_mode,redirect_uris,grant_types,response_types,created_at,updated_at)
         VALUES (?,?,'Login UI','System-managed public OAuth client used by the built-in Authrim Login UI.',TRUE,'none','cookie_fallback','[]','["authorization_code"]','["code"]',1,1)`,
        [clientId, TENANT]
      );
    }

    // Each RP fixture explicitly assigns both kinds; requests never rely on tenant fallback.
    await (world.db as DatabaseAdapter).execute(
      `INSERT INTO flow_assignments (id, tenant_id, target_type, target_id, flow_kind, flow_id, enabled, created_at, updated_at)
      SELECT 'rp-test-' || flow_kind, tenant_id, 'oidc_client', ?, flow_kind, flow_id, 1, 1, 1 FROM flow_assignments
      WHERE tenant_id = ? AND target_type = 'tenant' AND flow_kind IN ('login','registration')`,
      [CLIENT_ID, TENANT]
    );
    world.challenges = new ChallengeStore(memoryDurableObjectState() as never, {} as never);
    world.sessionStore = createSessionStore();
    world.sessions.clear();
    world.mail.length = 0;
    world.realHumanVerification = false;
    world.humanProofs.length = 0;
    world.noExistingUser = false;
    world.realRelatedOriginClient = false;
    world.socialEnabled = false;
    world.createdUser = undefined;
    world.registrationInputs.length = 0;
    world.afterStatement = undefined;
    runtimeHandlers.clearLoginRuntimeFlowVersionCacheForTests();
  });

  afterEach(() => logFixture.close());

  const browserWith = (sessionId?: string) => {
    const browser = new Browser(runtimeHandlers, directHandlers);
    if (sessionId) browser.cookies.set('authrim_session', sessionId);
    return browser;
  };

  /** Whether the authorization challenge has been used up (looking does not use it). */
  const challengeIsUsedUp = async (challengeId: string) => {
    const challenge = (await (world.challenges as ChallengeStore).getChallengeRpc(challengeId)) as {
      consumed?: boolean;
    } | null;
    return !challenge || challenge.consumed === true;
  };
  const failures = (browser: Browser) => browser.calls.filter((call) => /-> [45]\d\d$/.test(call));

  describe('the RP service-flow definition is the login source', () => {
    it.each(['passkey/login/start', 'passkey/signup/start', 'email-code/send'])(
      'refuses unbound credentials at %s without creating an account',
      async (method) => {
        world.noExistingUser = true;
        const response = await browserWith().post(`/api/v1/auth/direct/${method}`, {
          client_id: CLIENT_ID,
          email: EMAIL,
          display_name: 'New account',
          code_challenge: await s256('unbound-request-verifier'),
          code_challenge_method: 'S256',
          channel: 'browser',
        });
        expect(response.status).toBe(409);
        expect(response.json.error).toBe('flow_interaction_required');
        expect(world.createdUser).toBeUndefined();
        expect(world.mail).toHaveLength(0);
        expect(
          await (world.db as DatabaseAdapter).query('SELECT id FROM flow_interactions')
        ).toHaveLength(0);
      }
    );

    it.each([false, true])(
      'does not create an account implicitly through a login Flow (Login UI=%s)',
      async (hosted) => {
        if (!hosted) {
          await rp();
          const client = await managementClient();
          await client.save(CLIENT_ID, buildLoginFlowEditor(defaultLoginFlowSpec()), null, 'login');
        }
        world.noExistingUser = true;
        const browser = browserWith();
        const { interaction } = await startFlow(browser, { flowKind: 'login', viaLoginUI: hosted });
        const answer = await browser.post('/api/v1/auth/direct/email-code/send', {
          client_id: CLIENT_ID,
          email: EMAIL,
          code_challenge: await s256('unknown-email-verifier'),
          code_challenge_method: 'S256',
          channel: 'browser',
          runtime_interaction_id: interaction.id,
        });
        expect(answer.status).toBe(200);
        expect(world.createdUser).toBeUndefined();
        expect(world.mail).toHaveLength(0);
      }
    );

    async function managementClient() {
      const modulePath = path.resolve(__dirname, '../../../ar-management/src/admin-flows.ts');
      const management = (await import(modulePath)) as Record<string, Handler<{ Bindings: Env }>>;
      const app = new Hono<{
        Bindings: Env;
        Variables: { tenantId: string; adminAuth: unknown };
      }>();
      app.use('*', async (c, next) => {
        c.set('tenantId', TENANT);
        c.set('adminAuth', { userId: 'admin-1', authMethod: 'session' });
        await next();
      });
      app.get('/api/admin/clients/:id/service-flow', management.adminRpServiceFlowGetHandler);
      app.put('/api/admin/clients/:id/service-flow', management.adminRpServiceFlowPutHandler);
      const clientPath = path.resolve(
        __dirname,
        '../../../ar-admin-console/src/lib/api/rp-service-flow-client.ts'
      );
      type Definition = { editor: unknown; versionId: string | null; active: boolean };
      type Requester = (
        url: string,
        init?: RequestInit & { includeJsonContentType?: boolean }
      ) => Promise<Response>;
      const { createRpServiceFlowClient } = (await import(clientPath)) as {
        createRpServiceFlowClient: (request: Requester) => {
          get: (
            id: string,
            signal?: AbortSignal,
            kind?: 'login' | 'registration'
          ) => Promise<Definition | null>;
          save: (
            id: string,
            editor: unknown,
            version: string | null,
            kind?: 'login' | 'registration'
          ) => Promise<Definition>;
        };
      };
      return createRpServiceFlowClient(async (url, init) => {
        const { includeJsonContentType, ...request } = init ?? {};
        return app.request(
          ORIGIN + url,
          {
            ...request,
            headers: includeJsonContentType ? { 'Content-Type': 'application/json' } : {},
          },
          createEnv()
        );
      });
    }
    async function rp() {
      const db = world.db as DatabaseAdapter;
      await db.execute(
        `INSERT OR REPLACE INTO oauth_clients (client_id,client_name,redirect_uris,grant_types,response_types,created_at,updated_at,tenant_id) VALUES (?,?,'[]','["authorization_code"]','["code"]',1,1,?)`,
        [CLIENT_ID, 'RP service', TENANT]
      );
      await db.execute(
        "DELETE FROM flow_assignments WHERE tenant_id = ? AND target_type = 'oidc_client' AND target_id = ? AND flow_kind = 'login'",
        [TENANT, CLIENT_ID]
      );
      return db;
    }
    it.each(
      (['login', 'registration'] as const).flatMap((kind) =>
        (['opt-out', 'disabled'] as const).map((revocation) => ({ kind, revocation }))
      )
    )(
      'uses the common RP ID for native $kind and revokes the challenge on $revocation',
      async ({ kind, revocation }) => {
        const db = await rp();
        await db.execute(
          'UPDATE oauth_clients SET enabled=1,webauthn_related_origins=? WHERE tenant_id=? AND client_id=?',
          [JSON.stringify([ORIGIN]), TENANT, CLIENT_ID]
        );
        await installFlow(CLIENT_ID, {
          id: 'related-origin-flow',
          kind,
          steps: [
            {
              ...AUTH_STEP,
              component:
                kind === 'registration'
                  ? 'registration_method_selector'
                  : 'authentication_method_selector',
            },
            OIDC_COMPLETION,
          ],
          edges: [['auth', 'passkey', 'complete']],
        });
        world.realRelatedOriginClient = true;
        world.noExistingUser = true;
        const browser = browserWith();
        const flow = await browser.post('/api/v1/login/interactions/start', {
          client_id: CLIENT_ID,
          flow_kind: kind,
        });
        expect(flow.status).toBe(200);
        const id = (flow.json.interaction as { id: string }).id;
        const method = kind === 'registration' ? 'signup' : 'login';
        const verifier = 'v'.repeat(43);
        const started = await browser.post(
          `/api/v1/auth/direct/passkey/${method}/start`,
          {
            client_id: CLIENT_ID,
            code_challenge: await s256(verifier),
            code_challenge_method: 'S256',
            channel: 'browser',
          },
          { 'X-Authrim-Interaction-Id': id }
        );
        expect(started.status, JSON.stringify(started.json)).toBe(200);
        const options = started.json.options as { rpId?: string; rp?: { id: string } };
        expect(options.rpId ?? options.rp?.id).toBe('issuer.example.com');
        await db.execute(
          revocation === 'disabled'
            ? 'UPDATE oauth_clients SET enabled=0 WHERE tenant_id=? AND client_id=?'
            : 'UPDATE oauth_clients SET webauthn_related_origins=NULL WHERE tenant_id=? AND client_id=?',
          [TENANT, CLIENT_ID]
        );
        const finish = await browser.post(
          `/api/v1/auth/direct/passkey/${method}/finish`,
          {
            challenge_id: started.json.challenge_id,
            credential: { id: 'AQ', rawId: 'AQ', type: 'public-key', response: {} },
            code_verifier: verifier,
            channel: 'browser',
          },
          { 'X-Authrim-Interaction-Id': id }
        );
        expect(finish.status, JSON.stringify(finish.json)).toBe(403);
        expect(finish.json.direct_auth_artifact).toBeUndefined();
      }
    );

    it.each(['login', 'registration'] as const)(
      'uses this RP callback origin for passkey %s, without a tenant-wide allowlist entry',
      async (kind) => {
        const db = await rp();
        await db.execute(
          'UPDATE oauth_clients SET enabled=1,redirect_uris=? WHERE tenant_id=? AND client_id=?',
          [JSON.stringify([ORIGIN + '/callback']), TENANT, CLIENT_ID]
        );
        await installFlow(CLIENT_ID, {
          id: 'callback-origin-flow',
          kind,
          steps: [
            {
              ...AUTH_STEP,
              component:
                kind === 'registration'
                  ? 'registration_method_selector'
                  : 'authentication_method_selector',
            },
            OIDC_COMPLETION,
          ],
          edges: [['auth', 'passkey', 'complete']],
        });
        world.noExistingUser = true;
        const browser = browserWith();
        browser.env.ALLOWED_ORIGINS = 'https://admin.example.com';
        const start = await browser.post('/api/v1/login/interactions/start', {
          client_id: CLIENT_ID,
          flow_kind: kind,
        });
        expect(start.status).toBe(200);
        const id = (start.json.interaction as { id: string }).id;
        const request = () =>
          browser.request(
            new Request(
              `https://issuer.example.com/api/v1/auth/direct/passkey/${kind === 'registration' ? 'signup' : 'login'}/start`,
              {
                method: 'POST',
                headers: {
                  Origin: ORIGIN,
                  Host: 'issuer.example.com',
                  'Content-Type': 'application/json',
                  'X-Authrim-Interaction-Id': id,
                },
                body: JSON.stringify({
                  client_id: CLIENT_ID,
                  email: EMAIL,
                  code_challenge: 'a'.repeat(43),
                  code_challenge_method: 'S256',
                  channel: 'browser',
                }),
              }
            )
          );
        const allowed = await request();
        if (kind === 'registration') {
          // Origin admission must preserve the configured email-ownership requirement.
          expect(allowed.status).toBe(403);
          expect(await allowed.json()).toMatchObject({ reason: 'signup_email_check_required' });
        } else expect(allowed.status, await allowed.clone().text()).toBe(200);
        await db.execute(
          'UPDATE oauth_clients SET redirect_uris=? WHERE tenant_id=? AND client_id=?',
          [JSON.stringify(['https://another.example/callback']), TENANT, CLIENT_ID]
        );
        const denied = await request();
        expect(denied.status, await denied.clone().text()).toBe(403);
        expect(((await denied.json()) as { reason?: string }).reason).not.toBe(
          'signup_email_check_required'
        );
      }
    );
    it.skipIf(
      !existsSync(
        testEnvironment.AUTHRIM_CORE_SDK_PATH ??
          path.resolve(__dirname, '../../../../../js-core/packages/core/dist/index.js')
      )
    )(
      'continues the current registration definition through email verification, consent and reload before session issuance',
      async () => {
        const db = await rp();
        await installLoginConsentStatement();
        const spec = defaultRegistrationFlowSpec();
        spec.policy.email_check = 'before';
        spec.consents = [{ statements: [{ statement_id: 'statement_terms', required: true }] }];
        const client = await managementClient();
        const prior = await client.get(CLIENT_ID, undefined, 'registration');
        const saved = await client.save(
          CLIENT_ID,
          buildRegistrationFlowEditor(spec),
          prior?.versionId ?? null,
          'registration'
        );
        world.noExistingUser = true;
        const browser = browserWith();
        const { generateKeyPair, exportJWK, SignJWT } = await import('jose');
        const key = await generateKeyPair('ES256');
        const jwk = await exportJWK(key.publicKey);
        const replay = new Set<string>();
        browser.env.AUTH_RUNTIME_PORTS = {
          authorizationCodes: { store: async () => undefined },
          replayGuard: {
            record: async ({ key: jti }: { key: string }) => {
              if (replay.has(jti)) return 'replayed';
              replay.add(jti);
              return 'recorded';
            },
          },
        } as never;
        const signProof = async (url: string, token?: string) =>
          new SignJWT({
            htm: 'POST',
            htu: url,
            jti: crypto.randomUUID(),
            iat: Math.floor(Date.now() / 1000),
            ...(token ? { ath: await s256(token) } : {}),
          })
            .setProtectedHeader({ typ: 'dpop+jwt', alg: 'ES256', jwk })
            .sign(key.privateKey);
        let lastAuthenticatedRequest:
          | { url: string; body: Json; headers: Record<string, string> }
          | undefined;
        const corePath =
          testEnvironment.AUTHRIM_CORE_SDK_PATH ??
          path.resolve(__dirname, '../../../../../js-core/packages/core/dist/index.js');
        type View = {
          interaction: { flow_version_id: string };
          step: { component: string } | null;
          completed: boolean;
        };
        type Context = { interactionId: string };
        type PairedFlow = {
          start(input: { kind: string }): Promise<View>;
          get(): Promise<View | null>;
          prepare(method: string, kind: string): Promise<Context>;
          authenticate(
            context: Context,
            artifact: unknown,
            verifier: string
          ): Promise<{ view: View; result?: unknown }>;
          submit(input: { selectedHandle: string; input?: Record<string, unknown> }): Promise<View>;
        };
        type Sdk = {
          FlowRuntimeClient: new (input: {
            issuer: string;
            http: {
              fetch(
                url: string,
                options: { body?: string; headers?: Record<string, string> }
              ): Promise<unknown>;
            };
          }) => unknown;
          FlowRuntimeSession: new (input: {
            client: unknown;
            clientId: string;
            storage: unknown;
            storageKey: string;
            authenticationOnly: boolean;
            onAuthenticated(proof: { artifact: string; codeVerifier: string }): Promise<Json>;
          }) => PairedFlow;
        };
        const { FlowRuntimeClient, FlowRuntimeSession } = (await import(corePath)) as Sdk;
        const values = new Map<string, string>();
        const storage = {
          get: async (key: string) => values.get(key) ?? null,
          set: async (key: string, value: string) => {
            values.set(key, value);
          },
          remove: async (key: string) => {
            values.delete(key);
          },
        };
        let finalizations = 0;
        const makeFlow = () =>
          new FlowRuntimeSession({
            client: new FlowRuntimeClient({
              issuer: ORIGIN,
              http: {
                fetch: async (
                  url: string,
                  options: { body?: string; headers?: Record<string, string> }
                ) => {
                  const headers = { ...options.headers };
                  const token = headers['X-Authrim-Flow-Authorization'];
                  if (token || url.endsWith('/authenticate'))
                    headers.DPoP = await signProof(url, token);
                  const body = JSON.parse(options.body ?? '{}') as Json;
                  if (token) lastAuthenticatedRequest = { url, body, headers };
                  const response = await browser.post(new URL(url).pathname, body, headers);
                  return {
                    ok: response.status < 300,
                    status: response.status,
                    statusText: '',
                    data: response.json,
                    headers: Object.fromEntries(response.headers.entries()),
                  };
                },
              },
            }),
            clientId: CLIENT_ID,
            storage,
            storageKey: 'flow',
            authenticationOnly: true,
            onAuthenticated: async (proof: { artifact: string; codeVerifier: string }) => {
              finalizations++;
              const response = await browser.post(
                '/api/v1/auth/direct/session',
                {
                  client_id: CLIENT_ID,
                  direct_auth_artifact: proof.artifact,
                  code_verifier: proof.codeVerifier,
                  channel: 'browser',
                  defer_authorization_continuation: true,
                },
                { DPoP: await signProof(`${ORIGIN}/api/v1/auth/direct/session`) }
              );
              expect(response.status, JSON.stringify(response.json)).toBe(200);
              return response.json;
            },
          });
        const flow = makeFlow();
        const initial = await flow.start({ kind: 'registration' });
        expect(initial.interaction.flow_version_id).toBe(saved.versionId);
        const context = await flow.prepare('mail_otp', 'registration');
        const verifier = 'a'.repeat(43);
        const send = await browser.post(
          '/api/v1/auth/direct/email-code/send',
          {
            client_id: CLIENT_ID,
            email: EMAIL,
            code_challenge: await s256(verifier),
            code_challenge_method: 'S256',
            channel: 'browser',
            runtime_interaction_id: context.interactionId,
          },
          { 'X-Authrim-Interaction-Id': context.interactionId }
        );
        expect(send.status).toBe(200);
        const code = world.mail.at(-1)?.text.match(/\b(\d{6})\b/)?.[1];
        const verified = await browser.post('/api/v1/auth/direct/email-code/verify', {
          attempt_id: send.json.attempt_id,
          code,
          code_verifier: verifier,
          channel: 'browser',
        });
        expect(verified.status).toBe(200);
        const pending = await flow.authenticate(
          context,
          verified.json.direct_auth_artifact,
          verifier
        );
        expect(pending.view.step?.component).toBe('consent_policy');
        expect(pending.result).toBeUndefined();
        const sessionCount = world.sessions.size;
        const recoveryUrl = `${ORIGIN}/api/v1/login/interactions/${context.interactionId}/authenticate`;
        const recovered = await browser.post(
          new URL(recoveryUrl).pathname,
          {
            client_id: CLIENT_ID,
            direct_auth_artifact: verified.json.direct_auth_artifact,
            code_verifier: verifier,
            channel: 'browser',
            contract_hash: (
              await db.queryOne<{ contract_hash: string }>(
                'SELECT contract_hash FROM flow_interactions WHERE id=?',
                [context.interactionId]
              )
            )?.contract_hash,
            signature: (
              await db.queryOne<{ signature: string }>(
                'SELECT signature FROM flow_interactions WHERE id=?',
                [context.interactionId]
              )
            )?.signature,
          },
          { DPoP: await signProof(recoveryUrl) }
        );
        expect(recovered.status, JSON.stringify(recovered.json)).toBe(200);
        expect(world.sessions.size).toBe(sessionCount);
        expect(recovered.headers.get('set-cookie')).toBeNull();

        expect(lastAuthenticatedRequest).toBeDefined();
        const last = lastAuthenticatedRequest!;
        const replayed = await browser.post(new URL(last.url).pathname, last.body, last.headers);
        expect(replayed.status).toBe(401);
        const wrongHash = await browser.post(new URL(last.url).pathname, last.body, {
          ...last.headers,
          DPoP: await signProof(last.url, 'wrong-flow-credential'),
        });
        expect(wrongHash.status).toBe(401);

        expect(finalizations).toBe(0);
        expect(browser.cookies.has('authrim_session')).toBe(false);
        const resumed = makeFlow();
        const view = await resumed.get();
        expect(view?.step?.component).toBe('consent_policy');
        await expect(resumed.submit({ selectedHandle: 'accepted' })).rejects.toMatchObject({
          details: { category: 'recoverable' },
        });
        expect(finalizations).toBe(0);
        const completed = await resumed.submit({
          selectedHandle: 'accepted',
          input: {
            consent_item_decisions: { statement_terms: 'granted' },
          },
        });
        expect(completed.completed).toBe(true);
        expect(finalizations).toBe(1);
        expect(values.has('flow')).toBe(false);
        expect(browser.cookies.has('authrim_session')).toBe(true);
        expect(
          await db.query(
            "SELECT status FROM user_consent_records WHERE statement_id='statement_terms'"
          )
        ).toEqual([{ status: 'granted' }]);
      }
    );

    it('verifies an address for the same scoped account without creating another account or changing assurance', async () => {
      const db = await rp();
      await installFlow(CLIENT_ID, {
        id: 'ownership-registration',
        kind: 'registration',
        steps: [
          { ...AUTH_STEP, component: 'registration_method_selector' },
          {
            id: 'email:step',
            source_node_id: 'email',
            component: 'email_verification',
            render: true,
          },
          OIDC_COMPLETION,
        ],
        edges: [
          ['auth', 'passkey', 'email'],
          ['email', 'verified', 'complete'],
        ],
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { flowKind: 'registration' });
      expect((await selectMethod(browser, start, 'passkey')).status).toBe(200);
      world.createdUser = {
        id: 'new-passkey-account',
        email: '',
        email_verified: 0,
        created_at: new Date().toISOString(),
      };
      await db.execute('UPDATE flow_interactions SET user_id=? WHERE id=?', [
        world.createdUser.id,
        interaction.id,
      ]);
      // The credential verifier is the boundary here. Runtime, challenge consumption, scoped
      // authorization, email delivery, proof checking and Flow progression are real handlers.
      const sessionId = '0_session_ownership';
      world.sessions.set(sessionId, {
        id: sessionId,
        tenantId: TENANT,
        userId: world.createdUser.id,
        createdAt: Date.now(),
        expiresAt: Date.now() + 600_000,
        data: {
          flow_authentication: interaction.id,
          client_id: CLIENT_ID,
          runtime_interaction_id: interaction.id,
          amr: ['passkey'],
          auth_time: Math.floor(Date.now() / 1000),
        },
      });
      const authorization = `flow_auth:${crypto.randomUUID()}`;
      await (world.challenges as ChallengeStore).storeChallengeRpc({
        id: authorization,
        tenantId: TENANT,
        type: 'flow_authentication',
        userId: world.createdUser.id,
        challenge: authorization,
        ttl: 600,
        metadata: {
          interaction_id: interaction.id,
          client_id: CLIENT_ID,
          session_id: sessionId,
          final_artifact: crypto.randomUUID(),
        },
      });
      const body = {
        step_id: 'email:step',
        contract_hash: start.json.contract_hash,
        signature: start.json.signature,
      };
      const route = `/api/v1/login/interactions/${interaction.id}/email-verification`;
      expect((await browser.post(`${route}/send`, { ...body, email: EMAIL })).status).toBe(403);
      browser.flowAuthorization = authorization;
      const sent = await browser.post(`${route}/send`, { ...body, email: 'new@example.com' });
      expect(sent.status, JSON.stringify(sent.json)).toBe(200);
      expect(world.mail).toHaveLength(1);
      expect(
        (
          await browser.post(`${route}/verify`, {
            ...body,
            attempt_id: sent.json.attempt_id,
            code: 'wrong',
          })
        ).status
      ).toBe(400);
      expect(world.createdUser.email_verified).toBe(0);
      const code = world.mail[0].text.match(/\b(\d{6})\b/)?.[1];
      const result = await browser.post(`${route}/verify`, {
        ...body,
        attempt_id: sent.json.attempt_id,
        code,
      });
      expect(result.status, JSON.stringify(result.json)).toBe(200);
      expect(world.createdUser).toMatchObject({
        id: 'new-passkey-account',
        email: 'new@example.com',
        email_verified: 1,
      });
      expect((world.sessions.get(sessionId)?.data as Record<string, unknown>).amr).toEqual([
        'passkey',
      ]);
      expect(browser.cookies.has('authrim_session')).toBe(false);
      expect(
        (await browser.post(`${route}/verify`, { ...body, attempt_id: sent.json.attempt_id, code }))
          .status
      ).toBe(400);
      const completed = await browser.post(`/api/v1/login/interactions/${interaction.id}/submit`, {
        ...body,
        selected_handle: 'verified',
      });
      expect(completed.status, JSON.stringify(completed.json)).toBe(200);
    });

    it('does not let an RP without registration borrow the tenant registration interaction', async () => {
      const db = await rp();
      await db.execute(
        "DELETE FROM flow_assignments WHERE target_type='oidc_client' AND target_id=? AND flow_kind='registration'",
        [CLIENT_ID]
      );
      world.noExistingUser = true;
      const browser = browserWith();
      const start = await browser.post('/api/v1/login/interactions/start', {
        flow_kind: 'registration',
      });
      expect(start.status).toBe(200);
      const send = await browser.post('/api/v1/auth/direct/email-code/send', {
        client_id: CLIENT_ID,
        email: EMAIL,
        code_challenge: await s256('a'.repeat(43)),
        code_challenge_method: 'S256',
        channel: 'browser',
        runtime_interaction_id: (start.json.interaction as { id: string }).id,
      });
      expect(send.status).toBe(403);
      expect(world.createdUser).toBeUndefined();
      expect(world.mail).toHaveLength(0);
      expect(world.sessions.size).toBe(0);
    });

    it.each(['login', 'registration'] as const)(
      'completes RP Direct Auth %s without any Login UI assignment',
      async (kind) => {
        const db = await rp();
        await db.execute("DELETE FROM flow_assignments WHERE target_type='oidc_client'");
        const client = await managementClient();
        await client.save(
          CLIENT_ID,
          kind === 'login'
            ? buildLoginFlowEditor(defaultLoginFlowSpec())
            : buildRegistrationFlowEditor(defaultRegistrationFlowSpec()),
          null,
          kind
        );
        await db.execute("DELETE FROM flow_assignments WHERE target_type='tenant'");
        world.noExistingUser = kind === 'registration';
        const result = await signInByEmailCode(browserWith(), { flowKind: kind });
        expect(result.final?.json.completed).toBe(true);
        expect(result.start.json.assignment).toMatchObject({
          target_type: 'oidc_client',
          target_id: CLIENT_ID,
        });
      }
    );

    it.each(['login', 'registration'] as const)(
      'completes standalone Login UI %s without an RP assignment or authorization request',
      async (kind) => {
        const db = world.db as DatabaseAdapter;
        await db.execute("DELETE FROM flow_assignments WHERE target_type='oidc_client'");
        world.noExistingUser = kind === 'registration';
        const browser = browserWith();
        const result = await signInByEmailCode(browser, { flowKind: kind });
        expect(result.final?.json.completed).toBe(true);
        expect(browser.sessionCookie).toBeDefined();
        expect(result.final?.json.authentication).toBeUndefined();
        expect(result.continuation).toBeUndefined();
        const bound = await db.queryOne<{ client_id: string | null }>(
          'SELECT client_id FROM flow_interactions WHERE tenant_id=? AND id=?',
          [TENANT, result.interactionId]
        );
        expect(bound?.client_id).toBeNull();
      }
    );

    it.each(['login', 'registration'] as const)(
      'completes hosted %s without an RP Direct Auth definition and preserves the original authorization',
      async (kind) => {
        const db = await rp();
        await db.execute("DELETE FROM flow_assignments WHERE target_type='oidc_client'");
        world.noExistingUser = kind === 'registration';
        const challengeId = await storeAuthorizationChallenge({
          kind: 'login',
          issuer: ORIGIN,
          extra: { code_challenge: 'original-pkce-challenge', code_challenge_method: 'S256' },
        });
        const result = await signInByEmailCode(browserWith(), {
          flowKind: kind,
          challengeId,
          viaLoginUI: true,
        });
        expect(result.final?.json.completed).toBe(true);
        const continuationId = new URL(result.continuation!).searchParams.get(
          '_confirmation_challenge'
        );
        const continuation = await (world.challenges as ChallengeStore).getChallengeRpc(
          continuationId!
        );
        expect(continuation?.metadata?.authorization_request).toMatchObject({
          client_id: CLIENT_ID,
          redirect_uri: 'https://rp.example.com/callback',
          state: 'state_1',
          nonce: 'nonce_1',
          code_challenge: 'original-pkce-challenge',
          code_challenge_method: 'S256',
        });
      }
    );

    it.each(['login', 'registration'] as const)(
      'refuses missing Login UI %s instead of borrowing the configured RP definition',
      async (kind) => {
        const db = await rp();
        await db.execute("DELETE FROM flow_assignments WHERE target_type='oidc_client'");
        const client = await managementClient();
        await client.save(
          CLIENT_ID,
          kind === 'login'
            ? buildLoginFlowEditor(defaultLoginFlowSpec())
            : buildRegistrationFlowEditor(defaultRegistrationFlowSpec()),
          null,
          kind
        );
        await db.execute(
          "DELETE FROM flow_assignments WHERE target_type='tenant' AND flow_kind=?",
          [kind]
        );
        const challengeId = await storeAuthorizationChallenge({ kind: 'login', issuer: ORIGIN });
        const answer = await browserWith().post('/api/v1/login/interactions/start', {
          flow_kind: kind,
          target_type: 'tenant',
          authorization_challenge_id: challengeId,
        });
        expect(answer.status).toBe(409);
        expect(answer.json.error).toBe('flow_assignment_missing');
        expect(await db.query('SELECT id FROM flow_interactions')).toEqual([]);
      }
    );

    it('does not accept RP credentials for a Login UI interaction bound to that same RP', async () => {
      await rp();
      const client = await managementClient();
      await client.save(CLIENT_ID, buildLoginFlowEditor(defaultLoginFlowSpec()), null, 'login');
      const challengeId = await storeAuthorizationChallenge({ kind: 'login', issuer: ORIGIN });
      const browser = browserWith();
      const { interaction } = await startFlow(browser, { challengeId, viaLoginUI: true });
      const answer = await browser.post('/api/v1/auth/direct/email-code/send', {
        client_id: CLIENT_ID,
        email: EMAIL,
        code_challenge: await s256('v'.repeat(43)),
        code_challenge_method: 'S256',
        channel: 'browser',
        runtime_interaction_id: interaction.id,
        authorization_challenge_id: challengeId,
      });
      expect(answer.status).toBe(403);
      expect(world.mail).toEqual([]);
      expect(world.createdUser).toBeUndefined();
    });

    it('does not advertise registration when Login UI has no registration assignment', async () => {
      const db = await rp();
      await db.execute(
        "DELETE FROM flow_assignments WHERE target_type='tenant' AND flow_kind='registration'"
      );
      const challengeId = await storeAuthorizationChallenge({ kind: 'login', issuer: ORIGIN });
      const { start } = await startFlow(browserWith(), { challengeId, viaLoginUI: true });
      expect(stepsOf(start.json)[0]?.content).toMatchObject({
        login_ui_flows: { login: true, registration: false },
      });
    });

    it('keeps SAML registration availability when login uses the tenant assignment', async () => {
      const db = world.db as DatabaseAdapter;
      await db.execute(
        `INSERT INTO flow_assignments
        (id,tenant_id,target_type,target_id,flow_kind,flow_id,enabled,created_at,updated_at)
        SELECT 'saml-registration',tenant_id,'saml_sp','sp_1',flow_kind,flow_id,1,1,1
        FROM flow_assignments WHERE tenant_id=? AND target_type='tenant' AND flow_kind='registration'`,
        [TENANT]
      );
      await db.execute(
        "DELETE FROM flow_assignments WHERE target_type='tenant' AND flow_kind='registration'"
      );
      const { start } = await startFlow(browserWith(), { saml: true });
      expect(stepsOf(start.json)[0]?.content).toMatchObject({
        login_ui_flows: { login: true, registration: true },
      });
    });

    it.each([
      ['login', false, false],
      ['login', true, false],
      ['registration', false, false],
      ['registration', true, false],
      ['registration', true, true],
    ] as const)(
      'executes the entry-specific %s definition with hosted authorization=%s, switch from login=%s',
      async (kind, hosted, switchFromLogin) => {
        const db = await rp(),
          client = await managementClient();
        await db.execute(
          "DELETE FROM flow_assignments WHERE tenant_id=? AND target_type='oidc_client' AND target_id=?",
          [TENANT, CLIENT_ID]
        );
        for (const missingKind of ['login', 'registration']) {
          const missing = await browserWith().post('/api/v1/login/interactions/start', {
            client_id: CLIENT_ID,
            flow_kind: missingKind,
          });
          expect(missing.status).toBe(409);
          expect(missing.json.error).toBe('flow_assignment_missing');
        }
        expect(await db.query('SELECT id FROM flow_interactions')).toHaveLength(0);
        const login = buildLoginFlowEditor(defaultLoginFlowSpec());
        const registration = buildRegistrationFlowEditor(defaultRegistrationFlowSpec());
        const savedLogin = await client.save(CLIENT_ID, login, null, 'login');
        const savedRegistration = await client.save(CLIENT_ID, registration, null, 'registration');
        const saved = kind === 'registration' ? savedRegistration : savedLogin;
        expect(savedLogin.versionId).not.toBe(savedRegistration.versionId);
        expect((await client.get(CLIENT_ID, undefined, kind))?.editor).toEqual(
          kind === 'registration' ? registration : login
        );
        // An unrelated restrictive tenant default must not change either RP definition.
        const tenantVersions = await db.query<{ id: string; runtime_snapshot_json: string }>(
          `SELECT id, runtime_snapshot_json FROM flow_versions WHERE flow_id IN
           (SELECT flow_id FROM flow_assignments WHERE tenant_id=? AND target_type='tenant' AND flow_kind='registration')`,
          [TENANT]
        );
        for (const version of hosted ? [] : tenantVersions) {
          const runtime = JSON.parse(version.runtime_snapshot_json) as {
            ui: { steps: Array<{ component: string; config: Record<string, unknown> }> };
          };
          const step = runtime.ui.steps.find(
            (step) => step.component === 'registration_method_selector'
          );
          expect(step).toBeDefined();
          if (!step) throw new Error('Missing tenant registration step');
          step.config.registration_policy = {
            ...defaultRegistrationFlowSpec().policy,
            eligibility: 'invite',
          };
          await db.execute('UPDATE flow_versions SET runtime_snapshot_json=? WHERE id=?', [
            JSON.stringify(runtime),
            version.id,
          ]);
        }
        expect((await loadTenantRegistrationPolicy(db, TENANT))?.policy.eligibility).toBe(
          hosted ? 'open' : 'invite'
        );
        if (kind === 'registration') world.noExistingUser = true;
        const challengeId = hosted
          ? await storeAuthorizationChallenge({
              kind: 'login',
              issuer: ORIGIN,
              ...(kind === 'registration' && !switchFromLogin
                ? { extra: { prompt: 'create' } }
                : {}),
            })
          : undefined;
        const browser = browserWith();
        if (switchFromLogin) {
          await startFlow(browser, { flowKind: 'login', challengeId, viaLoginUI: true });
        }
        const result = await signInByEmailCode(browser, {
          flowKind: kind,
          challengeId,
          viaLoginUI: hosted,
        });
        expect(result.start.json.assignment).toMatchObject({
          target_type: hosted ? 'tenant' : 'oidc_client',
          target_id: hosted ? null : CLIENT_ID,
          flow_kind: kind,
        });
        if (hosted) {
          const assigned = await db.queryOne<{ flow_id: string; published_version_id: string }>(
            `SELECT a.flow_id, f.published_version_id FROM flow_assignments a
             JOIN flows f ON f.id=a.flow_id AND f.tenant_id=a.tenant_id
             WHERE a.tenant_id=? AND a.target_type='tenant' AND a.flow_kind=?`,
            [TENANT, kind]
          );
          expect(result.start.json.interaction).toMatchObject({
            flow_id: assigned?.flow_id,
            flow_version_id: assigned?.published_version_id,
          });
          const bound = await db.queryOne<{ client_id: string }>(
            'SELECT client_id FROM flow_interactions WHERE id=? AND tenant_id=?',
            [result.interactionId, TENANT]
          );
          expect(bound?.client_id).toBe(CLIENT_ID);
          expect(result.final?.json.authentication).toBeUndefined();
          const restored = await browser.post('/api/v1/login/interactions/start', {
            resume_interaction_id: result.interactionId,
            contract_hash: result.start.json.contract_hash,
            signature: result.start.json.signature,
          });
          expect(restored.status, JSON.stringify(restored.json)).toBe(200);
          expect(restored.json.contract).toMatchObject({
            protocol_context: {
              request: { target_type: 'tenant', target_id: null },
              oidc: { client_id: CLIENT_ID, authorization_challenge_id: challengeId },
            },
          });
        } else {
          expect(result.start.json.interaction).toMatchObject({
            flow_id: `rp-service:${TENANT}:${CLIENT_ID}${kind === 'registration' ? ':registration' : ''}`,
            flow_version_id: saved.versionId,
          });
        }
        expect(
          result.final?.json.interaction,
          JSON.stringify({
            final: result.final,
            steps: result.steps.map((value) => ({
              status: value.status,
              error: value.json.error,
              step: value.json.step,
            })),
          })
        ).toMatchObject({ state: 'completed' });
        if (challengeId) expect(await challengeIsUsedUp(challengeId)).toBe(true);
        const after = await client.get(
          CLIENT_ID,
          undefined,
          kind === 'registration' ? 'login' : 'registration'
        );
        expect(after?.versionId).toBe(
          kind === 'registration' ? savedLogin.versionId : savedRegistration.versionId
        );
      }
    );

    it('does not run a tenant default; saving this RP definition executes its screen through login completion', async () => {
      const db = await rp(),
        client = await managementClient();
      expect(await client.get(CLIENT_ID)).toBeNull();
      const missing = await browserWith().post('/api/v1/login/interactions/start', {
        client_id: CLIENT_ID,
        flow_kind: 'login',
      });
      expect(missing.status).toBe(409);
      expect(missing.json.error).toBe('flow_assignment_missing');
      expect(await db.query('SELECT id FROM flow_interactions')).toHaveLength(0);
      const editor = buildLoginFlowEditor(defaultLoginFlowSpec());
      // The exact compiler used by the RP form, preserving an extra screen and its routes.
      const next = 'protocol';
      // One way out per method: a method the Flow names no way out for is not offered.
      for (const method of ['mail_otp', 'passkey'])
        editor.edges.push({
          id: `auth:${method}`,
          source: 'authentication',
          source_handle: method,
          target: 'rp-welcome',
        });
      editor.nodes.push({
        id: 'rp-welcome',
        type: 'screen',
        title: 'RP welcome',
        position: { x: 0, y: 0 },
        config: { screen_ref: 'rp-welcome' },
      });
      editor.edges.push({
        id: 'welcome:next',
        source: 'rp-welcome',
        source_handle: 'submitted',
        target: next,
      });
      await db.execute(
        `INSERT INTO screens (id,tenant_id,screen_key,display_name,screen_kind,fields_json,is_active,is_system,created_at,updated_at) VALUES ('rp-welcome',?,'rp-welcome','RP welcome','custom','[]',1,0,1,1)`,
        [TENANT]
      );
      const compilerPath = path.resolve(
        __dirname,
        '../../../ar-admin-console/src/lib/pages/service-flows/rp-service-flow-definition.ts'
      );
      const { rpServiceFlowDefinition } = (await import(compilerPath)) as {
        rpServiceFlowDefinition: (
          editor: FlowEditorState | null,
          spec: ReturnType<typeof defaultLoginFlowSpec>,
          screen: string
        ) => FlowEditorState;
      };
      const definition = rpServiceFlowDefinition(editor, defaultLoginFlowSpec(), 'login');
      const saved = await client.save(CLIENT_ID, definition, null);
      expect(saved.active).toBe(true);
      expect((await client.get(CLIENT_ID))?.editor).toEqual(definition);
      const challengeId = await storeAuthorizationChallenge({ kind: 'login' });
      const result = await signInByEmailCode(browserWith(), { challengeId });
      expect(result.start.json.assignment).toMatchObject({
        target_type: 'oidc_client',
        target_id: CLIENT_ID,
      });
      expect(result.start.json.interaction).toMatchObject({
        flow_id: `rp-service:${TENANT}:${CLIENT_ID}`,
        flow_version_id: saved.versionId,
      });
      expect(result.selection.json.interaction).toMatchObject({
        current_step_id: 'rp-welcome:step',
      });
      expect(result.final?.json.interaction).toMatchObject({ state: 'completed' });
      expect(await challengeIsUsedUp(challengeId)).toBe(true);
      // Editing the RP definition advances only its version and preserves every other assignment.
      const others = await db.query("SELECT * FROM flow_assignments WHERE target_type='tenant'");
      const updated = await client.save(CLIENT_ID, definition, saved.versionId);
      expect(updated.versionId).not.toBe(saved.versionId);
      expect(await db.query("SELECT * FROM flow_assignments WHERE target_type='tenant'")).toEqual(
        others
      );
      const other = await browserWith().post('/api/v1/login/interactions/start', {
        client_id: 'unconfigured-rp',
        flow_kind: 'login',
      });
      expect(other.status).toBe(409);
      // The saved service method policy is also the runtime policy, not just a UI hint.
      await logFixture.adminAdapter.execute(
        `INSERT INTO settings_documents (
           id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
           name, name_key, base_profile_id, document_json, revision, status,
           created_at, updated_at
         ) VALUES ('rp-passkey-only', 'authentication_method_profile', 'tenant', ?, ?, 'named:rp passkey', 'RP passkey', 'rp passkey', NULL, ?, 1, 'active', 1, 1)`,
        [
          TENANT,
          TENANT,
          JSON.stringify({ 'authentication-methods.email_otp.login_enabled': false }),
        ]
      );
      const strict = rpServiceFlowDefinition(
        definition,
        { ...defaultLoginFlowSpec(), profileRef: 'rp-passkey-only' },
        'login'
      );
      await client.save(CLIENT_ID, strict, updated.versionId);
      const strictBrowser = browserWith();
      const started = await startFlow(strictBrowser, {});
      const auth = stepsOf(started.start.json).find(
        (step) => step.component === 'authentication_method_selector'
      );
      expect(auth?.config?.output_handles).toEqual(['passkey']);
      const rejected = await selectMethod(strictBrowser, started.start, 'mail_otp');
      expect(rejected.status).toBeGreaterThanOrEqual(400);
      expect((await selectMethod(strictBrowser, started.start, 'passkey')).status).toBe(200);
    });
    it('allows only one racing save for a published service version', async () => {
      const db = await rp(),
        client = await managementClient(),
        editor = buildLoginFlowEditor(defaultLoginFlowSpec());
      const first = await client.save(CLIENT_ID, editor, null);
      const results = await Promise.allSettled([
        client.save(CLIENT_ID, editor, first.versionId),
        client.save(CLIENT_ID, editor, first.versionId),
      ]);
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
      expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
      expect(
        await db.query('SELECT id FROM flow_versions WHERE flow_id = ?', [
          `rp-service:${TENANT}:${CLIENT_ID}`,
        ])
      ).toHaveLength(2);
      expect((await client.get(CLIENT_ID))?.active).toBe(true);
    });
    it('keeps the saved definition on validation, stale-write and database failures', async () => {
      const db = await rp(),
        client = await managementClient(),
        editor = buildLoginFlowEditor(defaultLoginFlowSpec());
      const saved = await client.save(CLIENT_ID, editor, null);
      const savedDefinition = await client.get(CLIENT_ID);
      expect(savedDefinition).toMatchObject(saved);
      await expect(client.save(CLIENT_ID, editor, null)).rejects.toThrow();
      await expect(
        client.save(CLIENT_ID, { nodes: [], edges: [] }, saved.versionId)
      ).rejects.toThrow();
      await db.execute(
        "CREATE TRIGGER reject_service_version BEFORE INSERT ON flow_versions BEGIN SELECT RAISE(ABORT,'cut write'); END"
      );
      await expect(client.save(CLIENT_ID, editor, saved.versionId)).rejects.toThrow();
      expect(await client.get(CLIENT_ID)).toEqual(savedDefinition);
      await db.execute(
        `INSERT INTO oauth_clients (client_id,client_name,redirect_uris,grant_types,response_types,created_at,updated_at,tenant_id) VALUES ('another-tenant-rp','Other RP','[]','["authorization_code"]','["code"]',1,1,'other-tenant')`
      );
      await expect(client.get('another-tenant-rp')).rejects.toThrow();
      await expect(client.save('another-tenant-rp', editor, null)).rejects.toThrow();
      expect(await client.get(CLIENT_ID)).toEqual(savedDefinition);
    });
  });

  it.each([
    'same',
    'missing_session',
    'other_user',
    'new_session',
    'bad_signature',
    'expired',
    'legacy',
  ])('recovers a committed completion only for its signed live session: %s', async (scenario) => {
    const browser = browserWith();
    const challengeId = await storeAuthorizationChallenge({ kind: 'login', clientId: CLIENT_ID });
    const result = await signInByEmailCode(browser, { challengeId });
    expect(result.final?.json.completed).toBe(true);
    const db = world.db as DatabaseAdapter;
    const before = await db.query("SELECT id FROM core_audit_events WHERE event_category = 'flow'");
    const sessionId = browser.sessionCookie;
    if (scenario === 'missing_session') browser.cookies.delete('authrim_session');
    if (scenario === 'other_user' || scenario === 'new_session') {
      const other = existingSession(0);
      const stored = world.sessions.get(other);
      if (stored && scenario === 'other_user') stored.userId = 'another-person';
      browser.cookies.set('authrim_session', other);
      expect(other).not.toBe(sessionId);
    }
    if (scenario === 'expired')
      await db.execute('UPDATE flow_interactions SET expires_at = ? WHERE id = ?', [
        Math.floor(Date.now() / 1000) - 1,
        result.interactionId,
      ]);
    if (scenario === 'legacy')
      await db.execute('UPDATE flow_interactions SET context_json = ? WHERE id = ?', [
        '{}',
        result.interactionId,
      ]);
    const resumed = await browser.post('/api/v1/login/interactions/start', {
      resume_interaction_id: result.interactionId,
      contract_hash: result.start.json.contract_hash,
      signature: scenario === 'bad_signature' ? 'invalid' : result.start.json.signature,
    });
    if (scenario === 'same') {
      expect(resumed.status).toBe(200);
      expect(resumed.json).toMatchObject({
        resumed: true,
        interaction: { state: 'completed', current_step_id: null },
        output: result.final?.json.output,
      });
    } else expect(resumed.status).toBeGreaterThanOrEqual(400);
    expect(await challengeIsUsedUp(challengeId)).toBe(true);
    expect(
      await db.query("SELECT id FROM core_audit_events WHERE event_category = 'flow'")
    ).toEqual(before);
  });

  describe.each([
    ['the default Flow (the selection leads to the completion)', undefined, undefined, undefined],
    ['a Flow with a screen after the selection', 'two-step-client', TWO_STEP_FLOW, undefined],
    [
      'a Flow with a consent on the selection',
      'consent-client',
      CONSENT_FLOW,
      { consent_item_decisions: { statement_terms: 'granted' } },
    ],
  ])('%s', (_name, flowClient, flowSpec, selectionInput) => {
    const oidcClientId = flowClient ?? CLIENT_ID;
    beforeEach(async () => {
      if (flowSpec) {
        if (flowSpec === CONSENT_FLOW) await installLoginConsentStatement();
        await installFlow(oidcClientId, flowSpec);
      }
    });

    it.each([
      ['SSO off, with a session made earlier', true, true],
      ['SSO off, without a session', true, false],
      ['SSO on, without a session', false, false],
    ])('email code, /authorize: %s', async (_label, ssoOff, hasSession) => {
      const sessionId = hasSession ? existingSession(60_000) : undefined;
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: ssoOff ? Date.now() : undefined,
        clientId: oidcClientId,
      });
      const browser = browserWith(sessionId);

      const result = await signInByEmailCode(browser, {
        challengeId,
        oidcClientId,
        selectionInput,
      });

      expect(result.selection.status).toBe(200);
      expect(result.finish?.status).toBe(200);
      // The session finish deferred the continuation: the Flow's completion gives it.
      expect(redirectOf(result.finish?.json)).toBeUndefined();
      expect(result.final?.status).toBe(200);
      expect(result.continuation).toBeDefined();
      expect(browser.sessionCookie).toBeDefined();
      expect(browser.sessionCookie).not.toBe(sessionId);
      expect(await challengeIsUsedUp(challengeId)).toBe(true);
      expect(failures(browser)).toEqual([]);
    });

    it('email code, /authorize: a session made 500 ms before the request does not answer it', async () => {
      // The challenge carries fresh_sign_in_after whenever the browser's session must not answer
      // it: SSO off, or prompt=create (the person switches from the sign-up page to signing in).
      // A session proven a moment earlier is still an earlier one.
      const sessionId = existingSession(500);
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
        clientId: oidcClientId,
      });
      const browser = browserWith(sessionId);

      const result = await signInByEmailCode(browser, {
        challengeId,
        oidcClientId,
        selectionInput,
      });

      expect(result.selection.status).toBe(200);
      expect(result.continuation).toBeDefined();
      // Signed in anew: the earlier session was not the answer.
      expect(browser.sessionCookie).toBeDefined();
      expect(browser.sessionCookie).not.toBe(sessionId);
      expect(await challengeIsUsedUp(challengeId)).toBe(true);
    });

    it('email code, /authorize for a re-authentication, with a session made earlier', async () => {
      const sessionId = existingSession(60_000);
      const challengeId = await storeAuthorizationChallenge({
        kind: 'reauth',
        clientId: oidcClientId,
      });
      const browser = browserWith(sessionId);

      const result = await signInByEmailCode(browser, {
        challengeId,
        oidcClientId,
        selectionInput,
      });

      expect(result.selection.status).toBe(200);
      expect(result.continuation).toBeDefined();
      expect(browser.sessionCookie).not.toBe(sessionId);
      expect(await challengeIsUsedUp(challengeId)).toBe(true);
    });

    it('email code, /login opened directly, without a session', async () => {
      const browser = browserWith();

      const result = await signInByEmailCode(browser, { oidcClientId, selectionInput });

      expect(result.selection.status).toBe(200);
      expect(result.final?.status).toBe(200);
      expect(result.final?.json.completed).toBe(true);
      expect(result.final?.json.output).toMatchObject({ action: expect.any(String) as unknown });
      expect(browser.sessionCookie).toBeDefined();
      expect(failures(browser)).toEqual([]);
    });

    it.each([
      ['SSO off, with a session made earlier', true, true],
      ['SSO off, without a session', true, false],
    ])('external provider, /authorize: %s', async (_label, _ssoOff, hasSession) => {
      const sessionId = hasSession ? existingSession(60_000) : undefined;
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
        clientId: oidcClientId,
      });
      const browser = browserWith(sessionId);

      const result = await signInByProvider(browser, {
        challengeId,
        oidcClientId,
        selectionInput,
      });

      expect(result.final?.status).toBe(200);
      expect(result.continuation).toBeDefined();
      expect(browser.sessionCookie).not.toBe(sessionId);
      expect(await challengeIsUsedUp(challengeId)).toBe(true);
    });
  });

  it('answers a completion submitted before anyone has signed in, and the sign-in still completes', async () => {
    const challengeId = await storeAuthorizationChallenge({
      kind: 'login',
      freshAfter: Date.now(),
    });
    const browser = browserWith(existingSession(60_000));
    const { start, interaction } = await startFlow(browser, { challengeId });
    const selection = await selectMethod(browser, start, 'mail_otp');
    expect(selection.json.completed).toBe(false);

    // Neither no session nor the older one lets the completion through.
    const attempt = await resumeAndComplete(browser, start, interaction.id);
    expect(attempt.final?.status).toBe(401);
    expect(attempt.final?.json).toMatchObject({ error: 'authentication_required' });
    expect(await challengeIsUsedUp(challengeId)).toBe(false);

    // The interaction is still there for the sign-in that follows.
    browser.cookies.set(
      'authrim_session',
      (() => {
        const id = `0_session_signed_in_${crypto.randomUUID()}`;
        world.sessions.set(id, {
          id,
          tenantId: TENANT,
          userId: 'user_existing',
          createdAt: Date.now(),
          expiresAt: Date.now() + 3_600_000,
          data: {
            amr: ['email_code'],
            authTime: Math.floor(Date.now() / 1000),
            proven_at: Date.now(),
          },
        });
        return id;
      })()
    );
    const done = await resumeAndComplete(browser, start, interaction.id);
    expect(done.final?.status).toBe(200);
    expect(done.continuation).toBeDefined();
    expect(await challengeIsUsedUp(challengeId)).toBe(true);
  });

  it('/authorize with SSO on: an earlier session answers the Flow without any sign-in', async () => {
    const sessionId = existingSession(60_000);
    const challengeId = await storeAuthorizationChallenge({ kind: 'login' });
    const browser = browserWith(sessionId);
    const { start } = await startFlow(browser, { challengeId });
    const interaction = start.json.interaction as { id: string; current_step_id: string };
    const current = stepsOf(start.json).find((step) => step.id === interaction.current_step_id);
    expect(current?.component).toBe('completion');

    const done = await resumeAndComplete(browser, start, interaction.id);

    expect(done.final?.status).toBe(200);
    expect(done.continuation).toBeDefined();
    expect(await challengeIsUsedUp(challengeId)).toBe(true);
  });

  it('/login opened directly with a session made earlier offers no method', async () => {
    const browser = browserWith(existingSession(60_000));
    const { start } = await startFlow(browser, {});
    const interaction = start.json.interaction as { current_step_id: string };
    const current = stepsOf(start.json).find((step) => step.id === interaction.current_step_id);

    expect(current?.component).toBe('completion');
  });

  describe('a registration Flow (the method, an account action, the completion)', () => {
    it('keeps the completion waiting past the account action, then completes after the code', async () => {
      const browser = browserWith();

      const result = await signInByEmailCode(browser, { flowKind: 'registration' });

      expect(result.selection.status).toBe(200);
      expect(result.selection.json.completed).toBe(false);
      expect(result.selection.json.step).toMatchObject({ component: 'completion' });
      expect(result.final?.status).toBe(200);
      expect(result.final?.json.completed).toBe(true);
      expect(browser.sessionCookie).toBeDefined();
      expect(failures(browser)).toEqual([]);
    });

    describe('for a prompt=create request (the sign-up page opened by /authorize)', () => {
      const confirmationOf = async (continuation: string | undefined) => {
        const id = new URL(continuation ?? 'https://invalid.example/').searchParams.get(
          '_confirmation_challenge'
        );
        expect(id).toBeTruthy();
        return (await (world.challenges as ChallengeStore).getChallengeRpc(id!)) as {
          userId: string;
          metadata: Record<string, unknown>;
        } | null;
      };

      it('signs the new person up, uses the challenge up and continues the request with prompt=create', async () => {
        const challengeId = await storeAuthorizationChallenge({
          kind: 'login',
          freshAfter: Date.now(),
          issuer: ORIGIN,
          extra: { prompt: 'create' },
        });
        const browser = browserWith();

        const result = await signInByEmailCode(browser, { flowKind: 'registration', challengeId });

        expect(result.final?.status).toBe(200);
        expect(result.final?.json.completed).toBe(true);
        expect(browser.sessionCookie).toBeDefined();
        expect(failures(browser)).toEqual([]);
        const used = (await (world.challenges as ChallengeStore).getChallengeRpc(challengeId)) as {
          consumed?: boolean;
        } | null;
        expect(!used || used.consumed === true).toBe(true);
        // The browser goes back to /authorize with the confirmation of this sign-up: the request
        // it continues is the original one, with its prompt (authorize then does not send the
        // person to sign up again, see the prompt=create tests of the authorization handler).
        expect(result.continuation).toMatch(
          /^https:\/\/app\.example\.com\/authorize\?_confirmation_challenge=/
        );
        const confirmation = await confirmationOf(result.continuation);
        expect(confirmation?.metadata).toMatchObject({
          purpose: 'authorize_confirmation',
          authorization_request: {
            prompt: 'create',
            client_id: CLIENT_ID,
            redirect_uri: 'https://rp.example.com/callback',
            state: 'state_1',
          },
        });
      });

      it('does not let a session the browser already holds answer the request', async () => {
        const sessionId = existingSession(500);
        const challengeId = await storeAuthorizationChallenge({
          kind: 'login',
          freshAfter: Date.now(),
          issuer: ORIGIN,
          extra: { prompt: 'create' },
        });
        const browser = browserWith(sessionId);

        const result = await signInByEmailCode(browser, { flowKind: 'registration', challengeId });

        expect(result.final?.status).toBe(200);
        // A new session, from the sign-up; the earlier one did not answer the request.
        expect(browser.sessionCookie).not.toBe(sessionId);
        expect(await confirmationOf(result.continuation)).not.toBeNull();
      });
    });

    it('does not complete for a browser that has not signed in', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { flowKind: 'registration' });
      await selectMethod(browser, start, 'mail_otp');

      const attempt = await resumeAndComplete(browser, start, interaction.id);

      expect(attempt.final?.status).toBe(401);
    });
  });

  describe('one step submitted twice at the same time (two tabs, a retried request)', () => {
    /**
     * Holds the next request whose statement matches `pattern` right after that statement. Resolves,
     * once it is held, to the function that lets it go on.
     */
    function holdAfter(pattern: RegExp): Promise<() => void> {
      return new Promise((held) => {
        world.afterStatement = async (sql) => {
          if (!pattern.test(sql)) return;
          world.afterStatement = undefined;
          await new Promise<void>((release) => held(release));
        };
      });
    }

    /** The completion step of the default login Flow the core migrations seed. */
    const COMPLETION_STEP = 'oidc-authorization-complete:step';
    const db = () => world.db as DatabaseAdapter;
    const interactionRow = (interactionId: string) =>
      db().queryOne<{
        state: string;
        current_step_id: string | null;
        submit_claim_expires_at: number | null;
      }>(
        'SELECT state, current_step_id, submit_claim_expires_at FROM flow_interactions WHERE id = ?',
        [interactionId]
      );
    const stepRows = async (interactionId: string) => {
      const row = await db().queryOne<{ steps_json: string | null }>(
        'SELECT steps_json FROM flow_interactions WHERE id = ?',
        [interactionId]
      );
      const steps = row?.steps_json
        ? (JSON.parse(row.steps_json) as Array<{
            step_id: string;
            state: string;
            created_at: number;
          }>)
        : [];
      return steps
        .slice()
        .sort(
          (a, b) =>
            a.created_at - b.created_at ||
            a.step_id.localeCompare(b.step_id) ||
            a.state.localeCompare(b.state)
        )
        .map(({ step_id, state }) => ({ step_id, state }));
    };
    const selectorRows = async (interactionId: string) =>
      (await stepRows(interactionId)).filter((row) => row.step_id !== COMPLETION_STEP);
    const completionRows = async (interactionId: string) =>
      (await stepRows(interactionId)).filter((row) => row.step_id === COMPLETION_STEP);

    it('advances once: the second is answered step_conflict and records nothing', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {});
      const stepsBefore = await stepRows(interaction.id);

      // The first submit stops right after it claimed the interaction.
      const held = holdAfter(/SET submit_claim_id = \?/);
      const firstDone = selectMethod(browser, start, 'mail_otp');
      const release = await held;
      const second = await selectMethod(browserWith(), start, 'mail_otp');
      // Nothing of the second is recorded: the step rows are as the first left them so far.
      expect(await stepRows(interaction.id)).toEqual(stepsBefore);
      release();
      const first = await firstDone;

      expect(first.status).toBe(200);
      expect(first.json.completed).toBe(false);
      expect([second.status, second.json]).toEqual([
        409,
        expect.objectContaining({
          error: 'step_conflict',
          error_code: 'AR_FLOW_STEP_CONFLICT',
          category: 'recoverable',
          action: 'retry_step',
          interaction_id: interaction.id,
        }),
      ]);
      // Advanced once: the selection completed once, one completion step entered, and the claim
      // let go of.
      expect(await completionRows(interaction.id)).toEqual([
        { step_id: COMPLETION_STEP, state: 'waiting_input' },
      ]);
      expect(
        (await selectorRows(interaction.id)).filter((row) => row.state !== 'completed')
      ).toEqual([]);
      expect(await interactionRow(interaction.id)).toEqual({
        state: 'active',
        current_step_id: COMPLETION_STEP,
        submit_claim_expires_at: null,
      });

      // The browser told to load the interaction again finds it where the winner left it.
      const resumed = await resume(browser, start, interaction.id);
      expect((resumed.json.interaction as { current_step_id: string }).current_step_id).toBe(
        COMPLETION_STEP
      );
    });

    it('saves nothing for a submit whose claim lapsed and was taken by another', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {});

      // The first submit stops after it read its step (claimed), and is held past its claim.
      const held = holdAfter(/SELECT steps_json FROM flow_interactions/);
      const firstDone = selectMethod(browser, start, 'mail_otp');
      const release = await held;
      await db().execute('UPDATE flow_interactions SET submit_claim_expires_at = 1 WHERE id = ?', [
        interaction.id,
      ]);
      const second = await selectMethod(browserWith(), start, 'mail_otp');
      expect(second.status).toBe(200);
      release();
      const first = await firstDone;

      expect([first.status, first.json.error]).toEqual([409, 'step_conflict']);
      expect(await completionRows(interaction.id)).toEqual([
        { step_id: COMPLETION_STEP, state: 'waiting_input' },
      ]);
      expect(await interactionRow(interaction.id)).toMatchObject({
        current_step_id: COMPLETION_STEP,
        submit_claim_expires_at: null,
      });
    });

    it('still saves a step held past its claim when no other submit took it', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {});

      const held = holdAfter(/SELECT steps_json FROM flow_interactions/);
      const firstDone = selectMethod(browser, start, 'mail_otp');
      const release = await held;
      await db().execute('UPDATE flow_interactions SET submit_claim_expires_at = 1 WHERE id = ?', [
        interaction.id,
      ]);
      release();

      expect((await firstDone).status).toBe(200);
      expect(await completionRows(interaction.id)).toHaveLength(1);
    });

    it('records nothing once its claim is too old to act on, and lets go of the step', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {});
      const stepsBefore = await stepRows(interaction.id);

      const held = holdAfter(/SET submit_claim_id = \?/);
      const firstDone = selectMethod(browser, start, 'mail_otp');
      const release = await held;
      // Later than the claim by more than its window: past the window to start recording.
      const realNow = Date.now.bind(Date);
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => realNow() + 11_000);
      try {
        release();
        const first = await firstDone;
        expect([first.status, first.json.error]).toEqual([409, 'step_conflict']);
      } finally {
        clock.mockRestore();
      }

      expect(await stepRows(interaction.id)).toEqual(stepsBefore);
      expect(await interactionRow(interaction.id)).toMatchObject({ submit_claim_expires_at: null });
      // Let go of: the step can be submitted at once.
      expect((await selectMethod(browser, start, 'mail_otp')).status).toBe(200);
    });

    it('serves a resume made while a submit holds the step where the submit left it', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {});

      const held = holdAfter(/SET submit_claim_id = \?/);
      const firstDone = selectMethod(browser, start, 'mail_otp');
      const release = await held;
      const resumed = resume(browserWith(), start, interaction.id);
      await new Promise((resolve) => setTimeout(resolve, 50));
      release();

      expect((await firstDone).status).toBe(200);
      expect(
        ((await resumed).json.interaction as { current_step_id: string }).current_step_id
      ).toBe(COMPLETION_STEP);
    });

    it('answers a resume step_conflict when a submit keeps holding the step', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {});
      await db().execute(
        "UPDATE flow_interactions SET submit_claim_id = 'other', submit_claim_expires_at = ? WHERE id = ?",
        [Math.floor(Date.now() / 1000) + 60, interaction.id]
      );

      const resumed = await browser.post('/api/v1/login/interactions/start', {
        resume_interaction_id: interaction.id,
        contract_hash: start.json.contract_hash,
        signature: start.json.signature,
      });

      expect([resumed.status, resumed.json.error]).toEqual([409, 'step_conflict']);
    });

    it('does not write a resume over a context saved after the resume read it', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {});

      // The resume stops right after it read the interaction; a submit then saves its context.
      const held = holdAfter(
        /SELECT id, flow_id[\s\S]*submit_claim_expires_at[\s\S]*FROM flow_interactions/
      );
      const resumed = resume(browser, start, interaction.id);
      const release = await held;
      const read = await db().queryOne<{ context_json: string }>(
        'SELECT context_json FROM flow_interactions WHERE id = ?',
        [interaction.id]
      );
      await db().execute('UPDATE flow_interactions SET context_json = ? WHERE id = ?', [
        JSON.stringify({ ...JSON.parse(read?.context_json ?? '{}'), saved_by_submit: true }),
        interaction.id,
      ]);
      release();
      expect((await resumed).status).toBe(200);

      const after = await db().queryOne<{ context_json: string }>(
        'SELECT context_json FROM flow_interactions WHERE id = ?',
        [interaction.id]
      );
      expect(JSON.parse(after?.context_json ?? '{}')).toMatchObject({ saved_by_submit: true });
    });

    it('does not save a submit over a resume written after the submit read the interaction', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {});
      const stepsBefore = await stepRows(interaction.id);

      // The submit stops right after it read the interaction; a resume then writes its context.
      const held = holdAfter(/SELECT id, flow_id[\s\S]*FROM flow_interactions/);
      const firstDone = selectMethod(browser, start, 'mail_otp');
      const release = await held;
      const resumed = await browserWith().post('/api/v1/login/interactions/start', {
        resume_interaction_id: interaction.id,
        contract_hash: start.json.contract_hash,
        signature: start.json.signature,
        locale: 'ja',
      });
      expect(resumed.status).toBe(200);
      release();
      const first = await firstDone;

      expect([first.status, first.json.error]).toEqual([409, 'step_conflict']);
      expect(await stepRows(interaction.id)).toEqual(stepsBefore);
      const row = await db().queryOne<{ context_json: string }>(
        'SELECT context_json FROM flow_interactions WHERE id = ?',
        [interaction.id]
      );
      expect(JSON.parse(row?.context_json ?? '{}')).toMatchObject({ locale: 'ja' });
    });

    it('lets go of the step when the submit is refused, so it can be submitted again at once', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {});
      expect((await selectMethod(browser, start, 'mail_otp')).status).toBe(200);

      // The completion, before anyone has signed in: refused after it was claimed.
      const refused = await resumeAndComplete(browser, start, interaction.id);
      expect(refused.final?.status).toBe(401);
      expect(await interactionRow(interaction.id)).toMatchObject({
        current_step_id: COMPLETION_STEP,
        submit_claim_expires_at: null,
      });
      const again = await resumeAndComplete(browser, start, interaction.id);
      expect([again.final?.status, again.final?.json.error]).toEqual([
        401,
        'authentication_required',
      ]);
    });
  });

  describe('a SAML request', () => {
    it('completes with the SAML continuation after the code, not before', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { saml: true });
      const selection = await selectMethod(browser, start, 'mail_otp');
      expect(selection.json.completed).toBe(false);
      const before = await resumeAndComplete(browser, start, interaction.id);
      expect(before.final?.status).toBe(401);

      const signedIn = await signInByEmailCode(browserWith(), { saml: true });

      expect(signedIn.final?.status).toBe(200);
      expect(signedIn.final?.json.output).toMatchObject({
        action: 'continue_protocol',
        protocol_continuation: { protocol: 'saml' },
      });
    });
  });

  describe('consent given at the method selection', () => {
    const consentRows = async () =>
      (await (world.db as DatabaseAdapter).query(
        'SELECT user_id AS subject_user_id, statement_id, status AS decision FROM user_consent_records'
      )) as Array<{ subject_user_id: string; statement_id: string; decision: string }>;

    beforeEach(async () => {
      await installLoginConsentStatement();
      await installFlow('consent-client', CONSENT_FLOW);
    });

    it('is refused when a required statement is not given', async () => {
      const browser = browserWith();
      const { start } = await startFlow(browser, { oidcClientId: 'consent-client' });

      const selection = await selectMethod(browser, start, 'mail_otp', {
        consent_item_decisions: {},
      });

      expect(selection.status).toBe(400);
      expect(selection.json.error).toBe('consent_required');
    });

    it('is recorded once, for the user who signs in, and for no one before', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
        clientId: 'consent-client',
      });
      const browser = browserWith(existingSession(60_000));

      const { start, interaction } = await startFlow(browser, {
        oidcClientId: 'consent-client',
        challengeId,
      });
      await selectMethod(browser, start, 'mail_otp', {
        consent_item_decisions: { statement_terms: 'granted' },
      });
      // Held: nothing is recorded while no one is signed in (not for the older session's user).
      expect(await consentRows()).toEqual([]);

      browser.cookies.set('authrim_session', existingSession(0));
      const done = await resumeAndComplete(browser, start, interaction.id);

      expect(done.final?.status).toBe(200);
      expect(await consentRows()).toEqual([
        { subject_user_id: 'user_existing', statement_id: 'statement_terms', decision: 'granted' },
      ]);
    });
  });

  describe('consent held across the sign-in, in the harder cases', () => {
    const CONSENT_SCREEN_FLOW: FlowSpec = {
      id: 'flow-consent-screen',
      kind: 'login',
      steps: [
        { ...AUTH_STEP, config: TERMS_REQUIRED },
        {
          id: 'welcome:step',
          source_node_id: 'welcome',
          component: 'screen',
          render: true,
          config: {},
        },
        OIDC_COMPLETION,
      ],
      edges: [
        ['auth', 'mail_otp', 'welcome'],
        ['welcome', 'submitted', 'complete'],
      ],
    };
    const given = { consent_item_decisions: { statement_terms: 'granted' } };
    const consentRows = async () =>
      (await (world.db as DatabaseAdapter).query(
        'SELECT user_id AS subject_user_id, statement_id, version AS statement_version, status AS decision FROM user_consent_records'
      )) as Array<{ subject_user_id: string; statement_version: string }>;
    const signedIn = (userId = 'user_existing') => existingSession(-50, 'email_code', userId);

    beforeEach(async () => {
      await installLoginConsentStatement();
      await installFlow('consent-client', CONSENT_FLOW);
    });

    it('is recorded when the Flow ends from a step after the selection, not only from the completion', async () => {
      await installFlow('consent-screen-client', CONSENT_SCREEN_FLOW);
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
        clientId: 'consent-screen-client',
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {
        oidcClientId: 'consent-screen-client',
        challengeId,
      });
      await selectMethod(browser, start, 'mail_otp', given);
      browser.cookies.set('authrim_session', signedIn());

      // The screen is submitted with a session: the Flow ends in the same request.
      const done = await resumeAndComplete(browser, start, interaction.id);

      expect(done.final?.status).toBe(200);
      expect(done.steps).toHaveLength(1);
      expect(done.continuation).toBeDefined();
      expect(await consentRows()).toHaveLength(1);
    });

    it('is recorded in the version it was given for; a newer version is asked for again', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
        clientId: 'consent-client',
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {
        oidcClientId: 'consent-client',
        challengeId,
      });
      await selectMethod(browser, start, 'mail_otp', given);

      // While the sign-in is under way the statement gets a newer version.
      const db = world.db as DatabaseAdapter;
      const now = Math.floor(Date.now() / 1000);
      await db.execute(
        "UPDATE consent_statement_versions SET is_current = 0 WHERE id = 'version_terms_1'"
      );
      await db.execute(
        `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, effective_at,
                                                 is_current, status, created_at, updated_at)
         VALUES ('version_terms_2', ?, 'statement_terms', '20260901', ?, 1, 'active', ?, ?)`,
        [TENANT, now, now, now]
      );
      browser.cookies.set('authrim_session', signedIn());
      const done = await resumeAndComplete(browser, start, interaction.id);

      expect(done.final?.status).toBe(400);
      expect(done.final?.json.error).toBe('consent_changed');
      expect(await consentRows()).toEqual([]);
      // Nothing was used up: the authorization request and the interaction are as they were.
      expect(await challengeIsUsedUp(challengeId)).toBe(false);
    });

    it('records the version it was given for when the statement has not changed', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { oidcClientId: 'consent-client' });
      await selectMethod(browser, start, 'mail_otp', given);
      browser.cookies.set('authrim_session', signedIn());

      await resumeAndComplete(browser, start, interaction.id);

      expect(await consentRows()).toEqual([
        expect.objectContaining({
          subject_user_id: 'user_existing',
          statement_version: '20260701',
        }),
      ]);
    });

    it('is recorded once when the completion is submitted twice at the same time', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { oidcClientId: 'consent-client' });
      await selectMethod(browser, start, 'mail_otp', given);
      const cookie = signedIn();
      const twin = browserWith(cookie);
      browser.cookies.set('authrim_session', cookie);

      const [first, second] = await Promise.all([
        resumeAndComplete(browser, start, interaction.id),
        resumeAndComplete(twin, start, interaction.id),
      ]);

      expect([first.final?.status, second.final?.status]).toContain(200);
      expect(await consentRows()).toHaveLength(1);
    });

    /** Two browsers, signed in as different users, both back at the same open interaction. */
    async function twoUsersAtOneInteraction() {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { oidcClientId: 'consent-client' });
      await selectMethod(browser, start, 'mail_otp', given);
      const other = browserWith(signedIn('user_other'));
      browser.cookies.set('authrim_session', signedIn('user_existing'));
      return {
        start,
        interactionId: interaction.id,
        first: { browser, resumed: await resume(browser, start, interaction.id) },
        second: { browser: other, resumed: await resume(other, start, interaction.id) },
      };
    }

    /**
     * Holds the next request whose statement matches `pattern` right after that statement. Resolves,
     * once it is held, to the function that lets it go on.
     */
    function holdAfter(pattern: RegExp): Promise<() => void> {
      return new Promise((held) => {
        world.afterStatement = async (sql) => {
          if (!pattern.test(sql)) return;
          world.afterStatement = undefined;
          await new Promise<void>((release) => held(release));
        };
      });
    }

    async function expectCompletedFor(interactionId: string, userId: string) {
      const rows = await consentRows();
      expect(rows).toHaveLength(1);
      expect(rows[0].subject_user_id).toBe(userId);
      expect(
        await (world.db as DatabaseAdapter).queryOne(
          'SELECT state, user_id FROM flow_interactions WHERE id = ?',
          [interactionId]
        )
      ).toEqual({ state: 'completed', user_id: userId });
    }

    it('is recorded for one user only when two sessions race to complete it', async () => {
      const { start, interactionId, first, second } = await twoUsersAtOneInteraction();

      const results = await Promise.all([
        completeResumed(first.browser, start, interactionId, first.resumed),
        completeResumed(second.browser, start, interactionId, second.resumed),
      ]);

      // Which one wins, and where the other is stopped, depends on how the requests interleave:
      // while the winner holds the step (its submit claimed the interaction), or after it (the
      // interaction is no longer open, whether or not the other had read it before). The three
      // tests below pin each order down.
      const winner = results.findIndex((result) => result.final?.status === 200);
      expect(winner).not.toBe(-1);
      const loser = results[1 - winner].final;
      expect([
        [409, 'step_conflict'],
        [409, 'interaction_not_active'],
      ]).toContainEqual([loser?.status, loser?.json.error]);
      await expectCompletedFor(interactionId, winner === 0 ? 'user_existing' : 'user_other');
    });

    it('holds the other user off while the first one is completing the interaction', async () => {
      const { start, interactionId, first, second } = await twoUsersAtOneInteraction();
      // The first completion stops right after it made the interaction its user's.
      const held = holdAfter(/SET user_id = \?/);
      const firstDone = completeResumed(first.browser, start, interactionId, first.resumed);
      const release = await held;

      const refused = await completeResumed(second.browser, start, interactionId, second.resumed);
      release();
      const done = await firstDone;

      // The first submit holds the step: the other is told to load the interaction again, and
      // records nothing.
      expect([refused.final?.status, refused.final?.json.error]).toEqual([409, 'step_conflict']);
      expect(done.final?.status).toBe(200);
      await expectCompletedFor(interactionId, 'user_existing');
    });

    it('refuses the other user when the first one completes the step it was submitting', async () => {
      const { start, interactionId, first, second } = await twoUsersAtOneInteraction();
      // The second submission stops right after it read the interaction, still open at the step.
      const held = holdAfter(/SELECT id, flow_id[\s\S]*FROM flow_interactions/);
      const secondDone = completeResumed(second.browser, start, interactionId, second.resumed);
      const release = await held;

      const done = await completeResumed(first.browser, start, interactionId, first.resumed);
      release();
      const refused = await secondDone;

      expect(done.final?.status).toBe(200);
      // What it read is out of date: its claim finds the interaction completed.
      expect([refused.final?.status, refused.final?.json.error]).toEqual([
        409,
        'interaction_not_active',
      ]);
      await expectCompletedFor(interactionId, 'user_existing');
    });

    it('refuses the other user once the first one has completed the interaction', async () => {
      const { start, interactionId, first, second } = await twoUsersAtOneInteraction();

      const done = await completeResumed(first.browser, start, interactionId, first.resumed);
      const refused = await completeResumed(second.browser, start, interactionId, second.resumed);

      expect(done.final?.status).toBe(200);
      expect([refused.final?.status, refused.final?.json.error]).toEqual([
        409,
        'interaction_not_active',
      ]);
      await expectCompletedFor(interactionId, 'user_existing');
    });

    it('goes back to the consent when the terms changed, so that it is asked for again', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { oidcClientId: 'consent-client' });
      await selectMethod(browser, start, 'mail_otp', given);
      const db = world.db as DatabaseAdapter;
      const now = Math.floor(Date.now() / 1000);
      await db.execute(
        "UPDATE consent_statement_versions SET is_current = 0 WHERE id = 'version_terms_1'"
      );
      await db.execute(
        `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, effective_at,
                                                 is_current, status, created_at, updated_at)
         VALUES ('version_terms_2', ?, 'statement_terms', '20260901', ?, 1, 'active', ?, ?)`,
        [TENANT, now, now, now]
      );
      browser.cookies.set('authrim_session', signedIn());
      const refused = await resumeAndComplete(browser, start, interaction.id);
      expect(refused.final?.json.error).toBe('consent_changed');

      // The browser resumes the same interaction: it is at the method selection again, with the
      // consent in its newer version, and nothing held.
      const resumed = await browser.post('/api/v1/login/interactions/start', {
        resume_interaction_id: interaction.id,
        contract_hash: start.json.contract_hash,
        signature: start.json.signature,
      });
      expect(resumed.status).toBe(200);
      const current = (resumed.json.interaction as { current_step_id: string }).current_step_id;
      expect(current).toBe('auth:step');
      expect(JSON.stringify(resumed.json)).toContain('20260901');

      // Given again, and with someone signed in, it is recorded in the newer version.
      const again = await browser.post(`/api/v1/login/interactions/${interaction.id}/submit`, {
        step_id: 'auth:step',
        node_id: 'auth',
        selected_handle: 'mail_otp',
        // The resume signed the contract as it is now: that one is submitted.
        contract_hash: resumed.json.contract_hash,
        signature: resumed.json.signature,
        input: given,
      });
      expect(again.status).toBe(200);
      expect(again.json.completed).toBe(true);
      expect(await consentRows()).toEqual([
        expect.objectContaining({
          subject_user_id: 'user_existing',
          statement_version: '20260901',
        }),
      ]);
    });

    it('does not mark the held consent recorded for a submit that lost its hold on the step', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { oidcClientId: 'consent-client' });
      await selectMethod(browser, start, 'mail_otp', given);
      browser.cookies.set('authrim_session', signedIn());
      const db = world.db as DatabaseAdapter;

      // The completion stops once it recorded the consent; meanwhile another submit took the step.
      const held = holdAfter(/INSERT INTO user_consent_records/);
      const refusedDone = resumeAndComplete(browser, start, interaction.id);
      const release = await held;
      await db.execute(
        "UPDATE flow_interactions SET submit_claim_id = 'other', submit_claim_expires_at = ? WHERE id = ?",
        [Math.floor(Date.now() / 1000) + 60, interaction.id]
      );
      release();
      const refused = await refusedDone;

      expect([refused.final?.status, refused.final?.json.error]).toEqual([409, 'step_conflict']);
      const interactionStepsRow = await db.queryOne<{ steps_json: string | null }>(
        'SELECT steps_json FROM flow_interactions WHERE id = ?',
        [interaction.id]
      );
      const parsedSteps = interactionStepsRow?.steps_json
        ? (JSON.parse(interactionStepsRow.steps_json) as Array<{
            step_id: string;
            state_json: string | null;
          }>)
        : [];
      const selection = parsedSteps.find((s) => s.step_id === 'auth:step');
      expect(JSON.parse(selection?.state_json ?? '{}')).not.toHaveProperty('held_consent_recorded');
    });

    it('does not go back to the consent for a submit that lost its hold on the step', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { oidcClientId: 'consent-client' });
      await selectMethod(browser, start, 'mail_otp', given);
      const db = world.db as DatabaseAdapter;
      const now = Math.floor(Date.now() / 1000);
      await db.execute(
        "UPDATE consent_statement_versions SET is_current = 0 WHERE id = 'version_terms_1'"
      );
      await db.execute(
        `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, effective_at,
                                                 is_current, status, created_at, updated_at)
         VALUES ('version_terms_2', ?, 'statement_terms', '20260901', ?, 1, 'active', ?, ?)`,
        [TENANT, now, now, now]
      );
      browser.cookies.set('authrim_session', signedIn());
      const before = await db.queryOne<{ current_step_id: string }>(
        'SELECT current_step_id FROM flow_interactions WHERE id = ?',
        [interaction.id]
      );

      // The completion stops once it made the interaction its user's; meanwhile its claim lapsed
      // and another submit took the step.
      const held = holdAfter(/SET user_id = \?/);
      const refusedDone = resumeAndComplete(browser, start, interaction.id);
      const release = await held;
      await db.execute(
        "UPDATE flow_interactions SET submit_claim_id = 'other', submit_claim_expires_at = ? WHERE id = ?",
        [now + 60, interaction.id]
      );
      release();
      const refused = await refusedDone;

      expect([refused.final?.status, refused.final?.json.error]).toEqual([409, 'step_conflict']);
      expect(
        await db.queryOne('SELECT current_step_id FROM flow_interactions WHERE id = ?', [
          interaction.id,
        ])
      ).toEqual(before);
      const stepsRow = await db.queryOne<{ steps_json: string | null }>(
        'SELECT steps_json FROM flow_interactions WHERE id = ?',
        [interaction.id]
      );
      const authSteps = (
        stepsRow?.steps_json
          ? (JSON.parse(stepsRow.steps_json) as Array<{ step_id: string; state: string }>)
          : []
      )
        .filter((s) => s.step_id === 'auth:step')
        .map(({ state }) => ({ state }));
      expect(authSteps).toEqual([{ state: 'completed' }]);
    });

    it('refuses what was accepted on a contract prepared before the terms changed, and serves a new one', async () => {
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { oidcClientId: 'consent-client' });
      const db = world.db as DatabaseAdapter;
      const now = Math.floor(Date.now() / 1000);
      await db.execute(
        "UPDATE consent_statement_versions SET is_current = 0 WHERE id = 'version_terms_1'"
      );
      await db.execute(
        `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, effective_at,
                                                 is_current, status, created_at, updated_at)
         VALUES ('version_terms_2', ?, 'statement_terms', '20260901', ?, 1, 'active', ?, ?)`,
        [TENANT, now, now, now]
      );
      const resume = (hash: string, signature: string) =>
        browser.post('/api/v1/login/interactions/start', {
          resume_interaction_id: interaction.id,
          contract_hash: hash,
          signature,
        });

      // A Worker that has the contract prepared before the change in its cache serves it again.
      const stale = await resume(
        start.json.contract_hash as string,
        start.json.signature as string
      );
      expect(JSON.stringify(stale.json)).toContain('20260701');
      const attempt = await browser.post(`/api/v1/login/interactions/${interaction.id}/submit`, {
        step_id: 'auth:step',
        node_id: 'auth',
        selected_handle: 'mail_otp',
        contract_hash: stale.json.contract_hash,
        signature: stale.json.signature,
        input: given,
      });
      // What would be accepted is not what was shown.
      expect(attempt.status).toBe(400);
      expect(attempt.json.error).toBe('consent_changed');

      // The interaction is prepared anew for every Worker: the terms as they are now are shown.
      const fresh = await resume(
        stale.json.contract_hash as string,
        stale.json.signature as string
      );
      expect(JSON.stringify(fresh.json)).toContain('20260901');
      const accepted = await browser.post(`/api/v1/login/interactions/${interaction.id}/submit`, {
        step_id: 'auth:step',
        node_id: 'auth',
        selected_handle: 'mail_otp',
        contract_hash: fresh.json.contract_hash,
        signature: fresh.json.signature,
        input: given,
      });
      expect(accepted.status).toBe(200);
    });

    it('finds the step to submit when an earlier step is run again after the consent is asked again', async () => {
      await installFlow('consent-steps-client', {
        id: 'flow-consent-steps',
        kind: 'login',
        steps: [
          { ...AUTH_STEP, config: TERMS_REQUIRED },
          { id: 'a:step', source_node_id: 'a', component: 'screen', render: true, config: {} },
          { id: 'b:step', source_node_id: 'b', component: 'screen', render: true, config: {} },
          OIDC_COMPLETION,
        ],
        edges: [
          ['auth', 'mail_otp', 'a'],
          ['a', 'submitted', 'b'],
          ['b', 'submitted', 'complete'],
        ],
      });
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
        clientId: 'consent-steps-client',
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, {
        oidcClientId: 'consent-steps-client',
        challengeId,
      });
      await selectMethod(browser, start, 'mail_otp', given);
      browser.cookies.set('authrim_session', signedIn());
      const submit = (stepId: string, handle: string, contract = start) =>
        browser.post(`/api/v1/login/interactions/${interaction.id}/submit`, {
          step_id: `${stepId}:step`,
          node_id: stepId,
          selected_handle: handle,
          contract_hash: contract.json.contract_hash,
          signature: contract.json.signature,
        });
      expect((await submit('a', 'submitted')).status).toBe(200);

      // The terms change before the Flow ends: B ends it, and it is refused.
      const db = world.db as DatabaseAdapter;
      const now = Math.floor(Date.now() / 1000);
      await db.execute(
        "UPDATE consent_statement_versions SET is_current = 0 WHERE id = 'version_terms_1'"
      );
      await db.execute(
        `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, effective_at,
                                                 is_current, status, created_at, updated_at)
         VALUES ('version_terms_2', ?, 'statement_terms', '20260901', ?, 1, 'active', ?, ?)`,
        [TENANT, now, now, now]
      );
      const refused = await submit('b', 'submitted');
      expect(refused.json.error).toBe('consent_changed');

      // Asked again, the Flow runs on from the selection, A again included: its step is found.
      const resumed = await browser.post('/api/v1/login/interactions/start', {
        resume_interaction_id: interaction.id,
        contract_hash: start.json.contract_hash,
        signature: start.json.signature,
      });
      expect((resumed.json.interaction as { current_step_id: string }).current_step_id).toBe(
        'auth:step'
      );
      const again = { ...start, json: { ...start.json, ...resumed.json } };
      const selected = await browser.post(`/api/v1/login/interactions/${interaction.id}/submit`, {
        step_id: 'auth:step',
        node_id: 'auth',
        selected_handle: 'mail_otp',
        contract_hash: again.json.contract_hash,
        signature: again.json.signature,
        input: given,
      });
      expect(selected.status).toBe(200);
      expect((await submit('a', 'submitted', again)).status).toBe(200);
      const last = await submit('b', 'submitted', again);
      expect(last.status).toBe(200);
      expect(last.json.completed).toBe(true);
    });

    it.each([
      ['a re-authentication', 'reauth'],
      ['a sign-in that asked for a new one', 'login'],
    ] as const)(
      'is not recorded, nor the interaction given, to another user once the challenge of %s is gone',
      async (_label, kind) => {
        const challengeId = await storeAuthorizationChallenge({
          kind,
          freshAfter: Date.now(),
          clientId: 'consent-client',
        });
        const first = browserWith(existingSession(60_000));
        const second = browserWith(existingSession(60_000));
        const one = await startFlow(first, { oidcClientId: 'consent-client', challengeId });
        const two = await startFlow(second, { oidcClientId: 'consent-client', challengeId });
        await selectMethod(first, one.start, 'mail_otp', given);
        await selectMethod(second, two.start, 'mail_otp', given);

        // The user it was asked of answers it by the first interaction; the challenge is then cleared.
        first.cookies.set('authrim_session', signedIn('user_existing'));
        const done = await resumeAndComplete(first, one.start, one.interaction.id);
        expect(done.final?.status).toBe(200);
        await (world.challenges as ChallengeStore).deleteChallengeRpc(challengeId);

        // Someone else, with a sign-in of their own, comes to the second interaction.
        second.cookies.set('authrim_session', signedIn('user_other'));
        const attempt = await resumeAndComplete(second, two.start, two.interaction.id);

        expect(attempt.final?.status).toBe(401);
        const rows = (await (world.db as DatabaseAdapter).query(
          'SELECT user_id FROM flow_interactions WHERE id = ?',
          [two.interaction.id]
        )) as Array<{ user_id: string | null }>;
        expect(rows).toEqual([{ user_id: null }]);
        // Only the first interaction's user has a record.
        expect((await consentRows()).map((row) => row.subject_user_id)).toEqual(['user_existing']);
      }
    );

    it('is not recorded for another user than the one a re-authentication was asked of', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'reauth',
        clientId: 'consent-client',
      });
      const browser = browserWith(existingSession(60_000));
      const { start, interaction } = await startFlow(browser, {
        oidcClientId: 'consent-client',
        challengeId,
      });
      await selectMethod(browser, start, 'mail_otp', given);
      // A new sign-in, made after the request, but by someone else.
      browser.cookies.set('authrim_session', signedIn('user_other'));

      const attempt = await resumeAndComplete(browser, start, interaction.id);

      expect(attempt.final?.status).toBe(401);
      expect(await consentRows()).toEqual([]);
      expect(await challengeIsUsedUp(challengeId)).toBe(false);

      // The user it was asked of can still answer it.
      browser.cookies.set('authrim_session', signedIn('user_existing'));
      const done = await resumeAndComplete(browser, start, interaction.id);
      expect(done.final?.status).toBe(200);
      expect(await consentRows()).toHaveLength(1);
    });
  });

  describe('how consent records are written', () => {
    const interaction = (id: string) => ({
      id,
      flow_id: 'flow_x',
      flow_version_id: 'fv_1',
      user_id: null,
      client_id: 'client_1',
      saml_sp_id: null,
      state: 'active',
      current_node_id: null,
      current_step_id: null,
      context_json: null,
      contract_hash: 'hash',
      signature: 'signature',
      expires_at: 0,
    });
    const policy = {
      id: 'policy_1',
      display_name: 'Policy',
      description: null,
      language: 'en',
      default_language: 'en',
      items: [
        {
          statement_id: 'statement_email',
          slug: 'email',
          category: 'custom',
          title: 'Email',
          description: '',
          document_url: null,
          inline_content: null,
          version: '20260101',
          version_id: 'v1',
          is_required: false,
          content_mode: 'checkbox',
          options: [],
          attribute_value_display: null,
          checkbox_mode: 'optional',
          checkbox_default_checked: false,
          binding_type: 'subject',
          binding_value: null,
          evidence_profile: null,
          language_fallback: null,
          display_order: 0,
        },
      ],
    } as never;
    const rows = async (sql: string) =>
      (await (world.db as DatabaseAdapter).query(sql)) as Array<Record<string, unknown>>;

    it('replaces a decision that is sent again with another: the last one stands', async () => {
      const db = world.db as DatabaseAdapter;
      const now = Math.floor(Date.now() / 1000);
      await db.execute(
        `INSERT INTO consent_statements (id, tenant_id, slug, category, created_at, updated_at)
         VALUES ('statement_email', ?, 'email', 'custom', ?, ?)`,
        [TENANT, now, now]
      );
      await db.execute(
        `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, effective_at,
                                                 is_current, status, created_at, updated_at)
         VALUES ('v1', ?, 'statement_email', '20260101', ?, 1, 'active', ?, ?)`,
        [TENANT, now, now, now]
      );
      const common = {
        c: { env: createEnv() } as never,
        db,
        tenantId: TENANT,
        interaction: interaction('interaction_1'),
        policy,
        userId: 'user_1',
      };

      // History rows get a random id and a millisecond created_at, so writes within the same
      // millisecond would have no stable order: give each decision its own second.
      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        const base = Date.now();
        for (const [index, decision] of (['accepted', 'rejected', 'rejected'] as const).entries()) {
          vi.setSystemTime(base + index * 1000);
          await recordFlowStatementConsents({
            ...common,
            decisions: { statement_email: { decision, selectedValue: null } },
          });
        }
      } finally {
        vi.useRealTimers();
      }

      // One record per statement, the last decision standing, and its history: the agreement, its
      // withdrawal (an agreement declined), then the decline recorded over the withdrawal; the
      // decline sent again is not written again.
      expect(await rows('SELECT user_id, version, status FROM user_consent_records')).toEqual([
        { user_id: 'user_1', version: '20260101', status: 'denied' },
      ]);
      const historyRows = await rows('SELECT history_json FROM user_consent_records');
      const historyActions = (
        typeof historyRows[0]?.history_json === 'string'
          ? (JSON.parse(historyRows[0].history_json) as Array<{ action: string }>)
          : []
      ).map(({ action }) => ({ action }));
      expect(historyActions).toEqual([
        { action: 'granted' },
        { action: 'withdrawn' },
        { action: 'denied' },
      ]);
    });
  });

  describe('a registration with a session already there', () => {
    it('is not answered by that session, and completes after its own sign-in', async () => {
      const oldSession = existingSession(3_600_000);
      const browser = browserWith(oldSession);
      const { start, interaction } = await startFlow(browser, { flowKind: 'registration' });
      expect(
        stepsOf(start.json).find(
          (step) =>
            step.id === (start.json.interaction as { current_step_id: string }).current_step_id
        )?.component
      ).toBe('registration_method_selector');

      const selection = await selectMethod(browser, start, 'mail_otp');
      expect(selection.json.completed).toBe(false);
      const early = await resumeAndComplete(browser, start, interaction.id);
      expect(early.final?.status).toBe(401);

      browser.cookies.set('authrim_session', existingSession(-50));
      const done = await resumeAndComplete(browser, start, interaction.id);
      expect(done.final?.status).toBe(200);
      expect(done.final?.json.completed).toBe(true);
    });
  });

  describe('a database that fails just after the authorization request was continued', () => {
    it('gives the same continuation again when the completion is submitted again', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { challengeId });
      await selectMethod(browser, start, 'mail_otp');
      browser.cookies.set('authrim_session', existingSession(-50));

      // The continuation is made (the challenge is used up); then the interaction cannot be saved.
      world.failNextTransaction = true;
      const failed = await resumeAndComplete(browser, start, interaction.id);
      expect(failed.final?.status).toBe(500);
      expect(await challengeIsUsedUp(challengeId)).toBe(true);

      const done = await resumeAndComplete(browser, start, interaction.id);

      expect(done.final?.status).toBe(200);
      expect(done.final?.json.completed).toBe(true);
      expect(done.continuation).toBeDefined();
    });

    it('gives it again after the challenge itself was cleared away', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { challengeId });
      await selectMethod(browser, start, 'mail_otp');
      browser.cookies.set('authrim_session', existingSession(-50));
      world.failNextTransaction = true;
      const failed = await resumeAndComplete(browser, start, interaction.id);
      expect(failed.final?.status).toBe(500);

      // The store's cleanup removes a record that was used, before its time.
      await (world.challenges as ChallengeStore).deleteChallengeRpc(challengeId);
      const done = await resumeAndComplete(browser, start, interaction.id);

      expect(done.final?.status).toBe(200);
      expect(done.continuation).toBeDefined();
    });

    it('does not give it to another user', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { challengeId });
      await selectMethod(browser, start, 'mail_otp');
      browser.cookies.set('authrim_session', existingSession(-50));
      world.failNextTransaction = true;
      await resumeAndComplete(browser, start, interaction.id);

      browser.cookies.set('authrim_session', existingSession(-50, 'email_code', 'user_other'));
      const other = await resumeAndComplete(browser, start, interaction.id);

      expect(other.continuation).toBeUndefined();
      expect(other.final?.status).not.toBe(200);
    });
  });

  describe('the address the browser is sent to when the Flow ends', () => {
    // What the Login UI does with it is judged by the UI (completion-redirect.test.ts, with the
    // same address): this pins what the server gives, in a local development setup, where the
    // issuer is plain http on a port of its own, apart from the UI.
    it("is the issuer's authorize address with the confirmation, as the UI is tested to accept", async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
        issuer: 'http://localhost:8787',
      });
      const browser = browserWith(existingSession(60_000));

      const result = await signInByEmailCode(browser, { challengeId });

      // The session finish (continuation deferred) gives the tenant's usual destination: the page
      // has to go on with the one the Flow's completion gives, or it never returns to the application.
      expect(result.finish?.json.redirect_url).not.toMatch(/_confirmation_challenge/);
      expect(result.final?.json.output).toMatchObject({
        redirect_url: expect.stringMatching(
          /^http:\/\/localhost:8787\/authorize\?_confirmation_challenge=[0-9a-f-]{36}$/
        ) as unknown,
      });
    });
  });

  describe('an authorization request that cannot be read just then', () => {
    it('decides no branch at a session check that runs on its own, and answers that it is not available', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
      });
      const browser = browserWith(existingSession(-50));
      // The request is read when the interaction is begun, and not when the session is checked.
      const store = world.challenges as ChallengeStore;
      const read = store.getChallengeRpc.bind(store);
      let reads = 0;
      store.getChallengeRpc = async (id: string) => {
        reads += 1;
        if (reads === 2) throw new Error('store unavailable');
        return read(id);
      };

      const attempt = await browser.post('/api/v1/login/interactions/start', {
        flow_kind: 'login',
        client_id: CLIENT_ID,
        authorization_challenge_id: challengeId,
      });
      store.getChallengeRpc = read;

      expect(attempt.status).toBe(503);
      expect(attempt.json).toMatchObject({
        error: 'temporarily_unavailable',
        action: 'retry_step',
      });
      // Asked again, it goes on as it should: the session is the one the request accepts.
      const again = await browser.post('/api/v1/login/interactions/start', {
        flow_kind: 'login',
        client_id: CLIENT_ID,
        authorization_challenge_id: challengeId,
      });
      expect(again.status).toBe(200);
    });
  });

  describe('an authorization request that has expired', () => {
    it('is found out at once, whether or not anyone has signed in, and says so', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { challengeId });
      // The request is gone (expired and cleared) before the sign-in is done.
      await (world.challenges as ChallengeStore).deleteChallengeRpc(challengeId);

      // Taking the interaction up again says so, with nobody signed in ...
      const resumed = await browser.post('/api/v1/login/interactions/start', {
        resume_interaction_id: interaction.id,
        contract_hash: start.json.contract_hash,
        signature: start.json.signature,
      });
      expect(resumed.status).toBe(400);
      expect(resumed.json.error).toBe('authorization_request_expired');

      // ... as does a step submitted, a method chosen for example ...
      const selection = await selectMethod(browser, start, 'mail_otp');
      expect(selection.status).toBe(400);
      expect(selection.json.error).toBe('authorization_request_expired');

      // ... and signing in does not change the answer, however often it is asked.
      browser.cookies.set('authrim_session', existingSession(-50));
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const after = await selectMethod(browser, start, 'mail_otp');
        expect(after.status).toBe(400);
        expect(after.json.error).toBe('authorization_request_expired');
      }
    });

    it('is the answer to a new start on it, not that the request is invalid', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
      });
      await (world.challenges as ChallengeStore).deleteChallengeRpc(challengeId);

      const start = await browserWith().post('/api/v1/login/interactions/start', {
        flow_kind: 'login',
        client_id: CLIENT_ID,
        authorization_challenge_id: challengeId,
      });

      expect(start.status).toBe(400);
      expect(start.json.error).toBe('authorization_request_expired');
    });

    it('does not cut off what was continued and can still be had', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { challengeId });
      await selectMethod(browser, start, 'mail_otp');
      browser.cookies.set('authrim_session', existingSession(-50));
      world.failNextTransaction = true;
      await resumeAndComplete(browser, start, interaction.id);
      await (world.challenges as ChallengeStore).deleteChallengeRpc(challengeId);

      // Its confirmation is there: the interaction is resumed and completes.
      const done = await resumeAndComplete(browser, start, interaction.id);
      expect(done.final?.status).toBe(200);
    });
  });

  describe('an audit store that fails when the Flow ends', () => {
    it('does not take the continuation away: the audit is logged, the browser is answered', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { challengeId });
      await selectMethod(browser, start, 'mail_otp');
      browser.cookies.set('authrim_session', existingSession(-50));

      world.failAudit = true;
      const done = await resumeAndComplete(browser, start, interaction.id);
      world.failAudit = false;

      expect(done.final?.status).toBe(200);
      expect(done.final?.json.completed).toBe(true);
      expect(done.continuation).toBeDefined();
      // The audit did fail (and only that did).
      const events = await logFixture.rows('core.flow_audit_events');
      expect(events.map((event) => event.event_type)).not.toContain('flow.interaction.completed');
    });
  });

  describe('an authorization request that cannot be continued just then', () => {
    it('leaves the interaction open and audits no success, then completes when submitted again', async () => {
      const challengeId = await storeAuthorizationChallenge({
        kind: 'login',
        freshAfter: Date.now(),
      });
      const browser = browserWith();
      const { start, interaction } = await startFlow(browser, { challengeId });
      await selectMethod(browser, start, 'mail_otp');
      browser.cookies.set('authrim_session', existingSession(-50));

      // The challenge is readable when the completion is checked and not when it is continued.
      const store = world.challenges as ChallengeStore;
      const read = store.getChallengeRpc.bind(store);
      let reads = 0;
      store.getChallengeRpc = async (id: string) => {
        reads += 1;
        if (reads === 2) throw new Error('store unavailable');
        return read(id);
      };
      const failed = await resumeAndComplete(browser, start, interaction.id);
      store.getChallengeRpc = read;

      expect(failed.final?.status).toBe(503);
      const events = await logFixture.rows('core.flow_audit_events');
      expect(events.map((event) => event.event_type)).not.toContain('flow.interaction.completed');
      expect(await challengeIsUsedUp(challengeId)).toBe(false);

      const done = await resumeAndComplete(browser, start, interaction.id);
      expect(done.final?.status).toBe(200);
      expect(done.continuation).toBeDefined();
    });
  });

  describe('failed sign-in attempts', () => {
    const attempts = () =>
      logFixture.rows('core.flow_audit_events').then((rows) =>
        rows
          .filter((row) => row.event_type === 'flow.sign_in_attempt.failed')
          .map(
            ({ interaction_id, user_id, method, reason_code, subject_hash, inquiry_number }) => ({
              interaction_id,
              user_id,
              method,
              reason_code,
              subject_hash,
              inquiry_number,
            })
          )
      );

    /** Starts an interaction and sends a code tied to `runtimeInteractionId`. */
    const sendCode = async (browser: Browser, runtimeInteractionId: string) => {
      const verifier = `verifier-${crypto.randomUUID()}`;
      const send = await browser.post('/api/v1/auth/direct/email-code/send', {
        client_id: CLIENT_ID,
        email: EMAIL,
        code_challenge: await s256(verifier),
        code_challenge_method: 'S256',
        channel: 'browser',
        scope: 'openid email',
        runtime_interaction_id: runtimeInteractionId,
      });
      expect(send.status).toBe(200);
      const code = world.mail.at(-1)?.text.match(/\b(\d{6})\b/)?.[1] as string;
      return { attemptId: send.json.attempt_id as string, verifier, code };
    };

    const verifyWrong = (
      browser: Browser,
      sent: { attemptId: string; verifier: string; code: string },
      headers: Record<string, string> = {}
    ) =>
      browser.post(
        '/api/v1/auth/direct/email-code/verify',
        {
          attempt_id: sent.attemptId,
          code: sent.code === '000000' ? '111111' : '000000',
          code_verifier: sent.verifier,
          channel: 'browser',
        },
        headers
      );

    it('records a wrong code with its interaction and the account as a subject hash', async () => {
      const browser = browserWith();
      const { interaction } = await startFlow(browser, {});
      const sent = await sendCode(browser, interaction.id);

      expect((await verifyWrong(browser, sent)).status).toBeGreaterThanOrEqual(400);

      const { computeInvestigationSubjectHash, loadInvestigationSubjectHmacKeysFromEnv } =
        await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
      const keys = loadInvestigationSubjectHmacKeysFromEnv({
        INVESTIGATION_SUBJECT_HMAC_KEYRING: INVESTIGATION_KEYRING,
      });
      expect(await attempts()).toEqual([
        {
          interaction_id: interaction.id,
          user_id: null,
          method: 'email_code',
          reason_code: 'invalid_code',
          subject_hash: await computeInvestigationSubjectHash(
            keys!.writeKey,
            TENANT,
            'user_existing'
          ),
          inquiry_number: expect.stringMatching(/^[0-9A-HJKMNP-TV-Z]{26}$/u) as unknown,
        },
      ]);
    });

    it('keeps no interaction it could not check, so nothing is recorded against it', async () => {
      const browser = browserWith();
      const response = await browser.post('/api/v1/auth/direct/email-code/send', {
        client_id: CLIENT_ID,
        email: EMAIL,
        code_challenge: await s256('bad-interaction-verifier'),
        code_challenge_method: 'S256',
        channel: 'browser',
        runtime_interaction_id: `int_${crypto.randomUUID()}`,
      });
      expect(response.status).toBe(403);
      expect(world.mail).toHaveLength(0);
      expect(await attempts()).toEqual([]);
    });

    it('records against the interaction checked at send, whatever the verify request names', async () => {
      const browser = browserWith();
      const { interaction: checked } = await startFlow(browser, {});
      const { interaction: other } = await startFlow(browserWith(), {});
      const sent = await sendCode(browser, checked.id);

      await verifyWrong(browser, sent, { 'X-Authrim-Interaction-Id': other.id });

      expect((await attempts()).map((row) => row.interaction_id)).toEqual([checked.id]);
    });

    it('records every failure of a known account with its hash, a challenge mismatch too', async () => {
      const browser = browserWith();
      const { interaction } = await startFlow(browser, {});
      const sent = await sendCode(browser, interaction.id);
      await browser.post('/api/v1/auth/direct/email-code/verify', {
        attempt_id: sent.attemptId,
        code: sent.code,
        code_verifier: 'another-verifier',
        channel: 'browser',
      });
      const [row] = await attempts();
      expect(row).toMatchObject({ reason_code: 'challenge_mismatch' });
      expect(row?.subject_hash).toMatch(/^isub:v1:g1:/u);
    });

    it("records with an interaction of the relying party's client, not the Login UI's", async () => {
      // The Login UI signs in as its own Direct Auth client; the interaction is the RP's.
      const browser = browserWith();
      await installFlow('consent-client', { ...TWO_STEP_FLOW, id: 'attempt-rp' });
      const { interaction } = await startFlow(browser, { oidcClientId: 'consent-client' });
      const sent = await sendCode(browser, interaction.id);
      await verifyWrong(browser, sent);
      expect((await attempts()).map((row) => row.interaction_id)).toEqual([interaction.id]);
    });

    it('records nothing more for an attempt refused for too many tries', async () => {
      // The tries before it were recorded each; the refusal adds no read to its path.
      const browser = browserWith();
      const { interaction } = await startFlow(browser, {});
      const sent = await sendCode(browser, interaction.id);
      world.rateLimiter = {
        incrementRpc: async () => ({ allowed: false, retryAfter: 60 }) as never,
      };
      try {
        expect((await verifyWrong(browser, sent)).status).toBe(429);
      } finally {
        world.rateLimiter = { incrementRpc: async () => ({ allowed: true }) };
      }
      expect(await attempts()).toEqual([]);
    });

    it('records no subject hash without the investigation keyring, and still records', async () => {
      const browser = browserWith();
      delete (browser.env as unknown as Record<string, unknown>).INVESTIGATION_SUBJECT_HMAC_KEYRING;
      const { interaction } = await startFlow(browser, {});
      const sent = await sendCode(browser, interaction.id);
      await verifyWrong(browser, sent);
      expect((await attempts()).map((row) => [row.reason_code, row.subject_hash])).toEqual([
        ['invalid_code', null],
      ]);
    });
  });

  describe('an external provider', () => {
    it.each([['a login dated by its auth_time', undefined, 'login']])(
      'answers an SSO-off sign-in with %s',
      async (_label, sessionData) => {
        const challengeId = await storeAuthorizationChallenge({
          kind: 'login',
          freshAfter: Date.now(),
        });
        const browser = browserWith(existingSession(60_000));

        const result = await signInByProvider(browser, {
          challengeId,
          sessionData: { authTime: Math.floor(Date.now() / 1000), ...(sessionData ?? {}) },
        });

        expect(result.final?.status).toBe(200);
        expect(result.continuation).toBeDefined();
      }
    );

    it('answers a re-authentication only with a login the provider was asked for', async () => {
      const challengeId = await storeAuthorizationChallenge({ kind: 'reauth' });
      const browser = browserWith(existingSession(60_000));

      // The provider answered from a session of its own: no new login was shown.
      const unrenewed = await signInByProvider(browser, {
        challengeId,
        sessionData: { authTime: Math.floor(Date.now() / 1000) },
      });
      expect(unrenewed.final?.status).toBe(401);
      expect(await challengeIsUsedUp(challengeId)).toBe(false);

      // A new login, dated by Authrim's own clock when it was asked for.
      const browser2 = browserWith(existingSession(60_000));
      const renewed = await signInByProvider(browser2, {
        challengeId,
        sessionData: {
          authTime: Math.floor(Date.now() / 1000),
          reauth_proven_amr: ['external_idp'],
          reauth_proven_at: Date.now() + 1000,
        },
      });
      expect(renewed.final?.status).toBe(200);
      expect(renewed.continuation).toBeDefined();
      expect(await challengeIsUsedUp(challengeId)).toBe(true);
    });
  });
  // Uses the published-runtime tables and real handlers above, and the built Core/Web SDK in
  // Chromium. Only storage/delivery infrastructure is fake; no SDK or Flow handler is mocked.
  describe.runIf(testEnvironment.AUTHRIM_SDK_BROWSER === '1')(
    'current SDK browser integration',
    () => {
      beforeEach(async () => {
        // These SDK clients are ordinary RPs, distinct from the setup-owned Login UI client.
        await (world.db as DatabaseAdapter).execute(
          "UPDATE oauth_clients SET client_name='SDK RP', description=NULL,is_trusted=0 WHERE client_id=? AND tenant_id=?",
          [CLIENT_ID, TENANT]
        );
      });
      it.each(['generated', 'manual'])(
        'runs %s forms through code, reload, consent, validation and back',
        async (mode) => {
          const { chromium } = await import('@playwright/test');
          world.realHumanVerification = true;
          await installLoginConsentStatement();
          const db = world.db as DatabaseAdapter;
          const fields = [
            {
              field: 'department',
              label: 'Department',
              required: true,
              block_type: 'select',
              store_to_profile: false,
              answer_targets: ['flow_event'],
              options: [{ value: 'engineering', label: 'Engineering' }],
            },
            {
              field: 'confirmed',
              label: 'Confirm',
              required: true,
              block_type: 'checkbox',
              store_to_profile: false,
              answer_targets: ['flow_event'],
            },
          ];
          for (const [key, screenFields] of [
            [
              'sdk-terms',
              [{ field: 'consent', label: 'Terms', required: false, block_type: 'consent_widget' }],
            ],
            ['sdk-profile', fields],
          ] as const) {
            await db.execute(
              `INSERT INTO screens (id, tenant_id, screen_key, display_name, screen_kind, fields_json, is_active, is_system, created_at, updated_at)
          VALUES (?, ?, ?, ?, 'custom', ?, 1, 0, 0, 0)`,
              [key, TENANT, key, key, JSON.stringify(screenFields)]
            );
          }
          await installFlow(CLIENT_ID, {
            id: 'sdk-published-flow',
            kind: 'login',
            steps: [
              { ...AUTH_STEP, config: { screen_ref: 'login', on_cancel: 'error' } },
              {
                id: 'code:step',
                source_node_id: 'code',
                component: 'screen',
                render: true,
                config: { screen_ref: 'code_input' },
              },
              {
                id: 'terms:step',
                source_node_id: 'terms',
                component: 'screen',
                render: true,
                config: { screen_ref: 'sdk-terms', ...TERMS_REQUIRED },
              },
              {
                id: 'profile:step',
                source_node_id: 'profile',
                component: 'screen',
                render: true,
                config: { screen_ref: 'sdk-profile' },
              },
              OIDC_COMPLETION,
            ],
            edges: [
              ['auth', 'mail_otp', 'code'],
              ['code', 'submitted', 'terms'],
              ['terms', 'submitted', 'profile'],
              ['profile', 'submitted', 'complete'],
            ],
          });
          const backend = new Browser(runtimeHandlers, directHandlers, true);
          const proxyPath = path.resolve(
            __dirname,
            '../../../../../js-web/examples/service-flow/server.js'
          );
          const { proxyRequest } = (await import(proxyPath)) as {
            proxyRequest: (
              request: Request,
              config: {
                issuer: string;
                clientId: string;
                appOrigin: string;
                fetch: (url: URL, init: RequestInit) => Promise<Response>;
              }
            ) => Promise<Response>;
          };
          // The application BFF binds the client/channel; it forwards the signed runtime and the
          // managed cookie server-side. It never returns OAuth tokens to the cookie-profile SDK.
          const browser = await chromium.launch({ headless: true });
          try {
            const page = await browser.newPage();
            let loseFlowResponse = true;
            let loseCompletionResponse = true;
            let loseExchangeResponse = mode === 'generated';
            let failExchangeRequest = mode === 'manual';
            let holdExchangeResponse = false;
            let releaseExchange: () => void = () => {
              throw new Error('No held exchange');
            };
            let exchangeReached = () => {};
            const exchangeHeld = new Promise<void>((resolve) => {
              exchangeReached = resolve;
            });

            await page.route(`${ORIGIN}/**`, async (route) => {
              const request = route.request();
              const pathname = new URL(request.url()).pathname;
              if (request.method() === 'GET' && !pathname.startsWith('/authrim/')) {
                if (pathname === '/sdk.js')
                  return route.fulfill({
                    contentType: 'text/javascript',
                    body: readFileSync(
                      path.resolve(
                        __dirname,
                        '../../../../../js-web/dist/authrim-web.umd.global.js'
                      ),
                      'utf8'
                    ),
                  });
                if (pathname === '/forms.js')
                  return route.fulfill({
                    contentType: 'text/javascript',
                    body: readFileSync(
                      path.resolve(
                        __dirname,
                        '../../../../../js-web/examples/service-flow/forms.js'
                      ),
                      'utf8'
                    ),
                  });
                return route.fulfill({
                  contentType: 'text/html',
                  body: '<!doctype html><form novalidate></form><script src="/sdk.js"></script>',
                });
              }
              if (pathname.endsWith('/authenticate') && failExchangeRequest) {
                failExchangeRequest = false;
                return route.fulfill({
                  status: 503,
                  contentType: 'application/json',
                  body: '{"error":"temporarily_unavailable"}',
                });
              }
              const incoming = new Request(request.url(), {
                method: request.method(),
                headers: request.headers(),
                body: request.postData(),
              });
              const send = (url: URL, init: RequestInit) => backend.request(new Request(url, init));
              const response = pathname.startsWith('/authrim/')
                ? await proxyRequest(incoming, {
                    issuer: ORIGIN,
                    clientId: CLIENT_ID,
                    appOrigin: ORIGIN,
                    fetch: send,
                  })
                : await backend.request(incoming);
              const headers = Object.fromEntries(response.headers);
              const cookies = response.headers.getSetCookie();
              if (cookies.length) headers['set-cookie'] = cookies.join('\n');
              if (
                loseFlowResponse &&
                pathname.endsWith('/submit') &&
                (request.postDataJSON() as { step_id?: string }).step_id === 'auth:step' &&
                response.ok
              ) {
                loseFlowResponse = false;
                return route.fulfill({
                  status: 503,
                  headers,
                  body: '{"error":"temporarily_unavailable"}',
                });
              }
              if (holdExchangeResponse && pathname === '/authrim/session/exchange') {
                holdExchangeResponse = false;
                await new Promise<void>((resolve) => {
                  releaseExchange = resolve;
                  exchangeReached();
                });
              }
              if (
                loseCompletionResponse &&
                pathname.endsWith('/submit') &&
                response.ok &&
                (await response.clone().json<{ completed?: boolean }>()).completed === true
              ) {
                loseCompletionResponse = false;
                return route.fulfill({
                  status: 503,
                  headers,
                  body: '{"error":"temporarily_unavailable"}',
                });
              }
              if (pathname.endsWith('/authenticate') && loseExchangeResponse) {
                loseExchangeResponse = false;
                // The internal Flow session committed, but its scoped credential response was lost.
                // Retrying the same proof must recover it without issuing another session.
                return route.fulfill({
                  status: 503,
                  headers,
                  body: '{"error":"temporarily_unavailable"}',
                });
              }
              await route.fulfill({
                status: response.status,
                headers,
                body: await response.text(),
              });
            });
            const initialize = async () => {
              await page.goto(ORIGIN);
              await page.evaluate(`(async () => {
            window.auth = await AuthrimWeb.createAuthrim({ issuer: '${ORIGIN}', clientId: '${CLIENT_ID}', profile: 'cookie', serverSession: { flowEndpoint: '/authrim/runtime' } });
            window.forms = await import('/forms.js');
            window.current = (await auth.flow.get()).data;
          })()`);
            };
            const submit = () =>
              page.evaluate(`(async () => {
          const result = await auth.flow.submit({ selectedHandle: 'submitted', visitId: current.interaction.current_visit_id,
            input: forms.readForm(document.querySelector('form'), current.step) });
          if (result.data) current = result.data;
          else forms.showError(document.querySelector('form'), result.error);
          return result;
        })()`);
            const render = async () => {
              if (mode === 'generated')
                return page.evaluate(
                  "forms.renderForm(document.querySelector('form'), current.step)"
                );
              return page.evaluate(`document.querySelector('form').innerHTML = current.step.source_node_id === 'terms'
            ? '<label>Terms<input type="checkbox" name="consent:statement_terms"></label>'
            : '<label>Department<select name="department"><option value=""></option><option value="engineering">Engineering</option></select></label><label>Confirm<input type="checkbox" name="confirmed"></label>'`);
            };
            await initialize();
            expect(
              await page.evaluate(
                '(async () => { current = (await auth.flow.start()).data; return current.contract.flow_id; })()'
              )
            ).toBe('sdk-published-flow');
            expect(
              await page.evaluate(
                `(async () => { const result = await auth.emailCode.send('${EMAIL}', { humanVerificationResponse: 'proof-send' }); return result.error; })()`
              )
            ).toBeNull();
            let code = world.mail.at(-1)?.text.match(/\b(\d{6})\b/)?.[1];
            expect(code).toBeDefined();
            expect(
              await page.evaluate(
                "(async () => { const r = await auth.flow.submit({ selectedHandle: 'mail_otp' }); current = r.data; return r.error ?? current.step.source_node_id; })()"
              )
            ).toMatchObject({ status: 503 }); // Server advanced, but the response was lost.
            await initialize(); // Recreate the SDK with the tab's transaction storage, not its JS heap.
            expect(await page.evaluate('current.step.source_node_id')).toBe('code');
            const beforeNoProof = world.mail.length;
            expect(
              await page.evaluate(
                `(async () => { const r = await auth.emailCode.send('${EMAIL}'); return r.error; })()`
              )
            ).toBeNull();
            expect(world.mail).toHaveLength(beforeNoProof); // Required proof omitted: never delivered.
            expect(
              await page.evaluate(
                `(async () => { const r = await auth.emailCode.send('${EMAIL}', { humanVerificationResponse: 'proof-resend' }); return r.error; })()`
              )
            ).toBeNull();
            expect(world.mail).toHaveLength(beforeNoProof + 1);
            code = world.mail.at(-1)?.text.match(/\b(\d{6})\b/)?.[1];
            // A refused back must leave this still-current code attempt usable.
            expect(await page.evaluate("auth.flow.back('unavailable')")).toMatchObject({
              error: { error: 'back_not_allowed' },
            });
            expect(
              await page.evaluate(`(async () => {
          const r = await auth.emailCode.verify('${EMAIL}', '${code === '000000' ? '111111' : '000000'}');
          return { status: r.error?.status, isNetworkError: r.error?.error === 'network_error' };
        })()`)
            ).toMatchObject({ status: 400, isNetworkError: false });
            expect(
              await page.evaluate(
                `(async () => { const r = await auth.emailCode.verify('${EMAIL}', '${code}'); return !!r.error; })()`
              )
            ).toBe(true);
            expect(await page.evaluate('auth.emailCode.getPendingVerification().phase')).toBe(
              'exchange'
            );
            const sessionsBeforeRetry = world.sessions.size;
            await initialize();
            expect(
              await page.evaluate('auth.emailCode.hasPendingVerification("user@example.com")')
            ).toBe(true);
            expect(
              await page.evaluate(
                `(async () => { const r = await auth.emailCode.verify('${EMAIL}', ''); return r.error ?? r.data.user.id; })()`
              )
            ).toMatchObject({ error: 'interaction_required' });
            expect(world.sessions.size).toBe(sessionsBeforeRetry + (mode === 'manual' ? 1 : 0));
            expect(await page.evaluate('auth.session.get()')).toMatchObject({
              data: null,
              error: null,
            });
            expect(
              (await page.context().cookies()).some((cookie) => cookie.name === 'authrim_session')
            ).toBe(false);
            expect(
              await page.evaluate(
                "(async () => { const r = await auth.flow.submit({ selectedHandle: 'submitted' }); current = r.data; return r.error ?? current.step.source_node_id; })()"
              )
            ).toBe('terms');
            await initialize();
            await render();
            expect(await submit()).toMatchObject({
              error: { error: 'consent_required', action: 'retry_step', status: 400 },
            });
            const interactionBefore = await page.evaluate('current.interaction.id');
            const now = Math.floor(Date.now() / 1000);
            await db.execute(
              "UPDATE consent_statement_versions SET is_current = 0 WHERE id = 'version_terms_1'"
            );
            await db.execute(
              `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, effective_at, is_current, status, created_at, updated_at)
          VALUES ('version_terms_2', ?, 'statement_terms', '20260901', ?, 1, 'active', ?, ?)`,
              [TENANT, now, now, now]
            );
            await page.locator('[name="consent:statement_terms"]').check();
            expect(await submit()).toMatchObject({
              error: { error: 'consent_changed', status: 400 },
            });
            await initialize();
            expect(await page.evaluate('current.interaction.id')).toBe(interactionBefore);
            expect(
              await page.evaluate('current.step.content.consent_policy.items[0].version')
            ).toBe('20260901');
            await render();
            await page.locator('[name="consent:statement_terms"]').check();
            expect(await submit()).toMatchObject({
              data: { step: { source_node_id: 'profile' } },
              error: null,
            });
            await initialize();
            await render();
            expect(await submit()).toMatchObject({
              error: {
                error: 'invalid_screen_answers',
                field: 'department',
                problem: 'required',
                status: 400,
              },
            });
            expect(await page.locator('[name="department"]').getAttribute('aria-invalid')).toBe(
              'true'
            );
            await page.locator('[name="department"]').selectOption('engineering');
            expect(await submit()).toMatchObject({
              error: { field: 'confirmed', problem: 'required' },
            });
            expect(
              await page.evaluate(
                "auth.flow.submit({ selectedHandle: 'submitted', input: { fields: { hidden: 'injected' } } })"
              )
            ).toMatchObject({ error: { field: 'hidden', problem: 'unknown_field' } });
            const oldVisit = String(await page.evaluate('current.interaction.current_visit_id'));
            expect(
              await page.evaluate(
                "(async () => { const r = await auth.flow.back('sdk-terms'); current = r.data; return r.error ?? current.step.source_node_id; })()"
              )
            ).toBe('terms');
            expect(
              await page.evaluate(
                `auth.flow.submit({ selectedHandle: 'submitted', visitId: '${oldVisit}' })`
              )
            ).toMatchObject({ error: { error: 'invalid_state' } });
            await render();
            await page.locator('[name="consent:statement_terms"]').check();
            expect(await submit()).toMatchObject({ error: null });
            await render();
            await page.locator('[name="department"]').selectOption('engineering');
            await page.locator('[name="confirmed"]').check();
            expect(await submit()).toMatchObject({ error: { status: 503 } });
            await initialize();
            expect(await page.evaluate('current')).toMatchObject({
              completed: true,
              step: null,
              output: { action: 'continue_protocol' },
            });
            await initialize();
            expect(await page.evaluate('current')).toBeNull();
            expect(
              await db.query('SELECT user_id, statement_id FROM user_consent_records')
            ).toEqual([{ user_id: 'user_existing', statement_id: 'statement_terms' }]);
            // A new authorization request can be cancelled on the code screen without consuming
            // or reviving the outstanding PKCE attempt after reload.
            const challengeId = await storeAuthorizationChallenge({
              kind: 'login',
              freshAfter: Date.now() + 50,
            });
            expect(
              await page.evaluate(`(async () => {
            const r = await auth.flow.start({ authorizationChallengeId: '${challengeId}' }); current = r.data;
            return r.error ?? current.interaction.cancel_available;
          })()`)
            ).toBe(true);
            expect(
              await page.evaluate(
                `(async () => { const r = await auth.emailCode.send('${EMAIL}', { humanVerificationResponse: 'proof-cancel' }); return r.error; })()`
              )
            ).toBeNull();
            expect(
              await page.evaluate(
                "(async () => { const r = await auth.flow.submit({ selectedHandle: 'mail_otp' }); current = r.data; return r.error; })()"
              )
            ).toBeNull();
            await initialize();
            expect(await page.evaluate('!!auth.emailCode.getPendingVerification()')).toBe(true);
            expect(
              await page.evaluate(
                '(async () => { const r = await auth.flow.cancel(); return r.error ?? r.data.redirect_url; })()'
              )
            ).toContain('error=access_denied');
            expect(await page.evaluate('auth.emailCode.getPendingVerification()')).toBeNull();
            expect(await challengeIsUsedUp(challengeId)).toBe(true);
            await initialize();
            expect(await page.evaluate('current')).toBeNull();
            if (mode === 'generated') {
              expect(await page.evaluate('auth.signOut()')).toMatchObject({ error: null });
              await installFlow(CLIENT_ID, {
                id: 'logout-race-flow',
                kind: 'login',
                steps: [AUTH_STEP, OIDC_COMPLETION],
                edges: [['auth', 'mail_otp', 'complete']],
              });
              await page.evaluate(`(async () => {
              await auth.flow.start();
              await auth.emailCode.send('${EMAIL}', {humanVerificationResponse:'proof-logout-race'});
              await auth.flow.submit({selectedHandle:'mail_otp'});
              window.authEvents = [];
              auth.on('auth:login', () => authEvents.push('login'));
              auth.on('auth:logout', () => authEvents.push('logout'));
            })()`);
              const raceCode = world.mail.at(-1)?.text.match(/\b(\d{6})\b/)?.[1];
              expect(raceCode).toBeDefined();
              holdExchangeResponse = true;
              const verification = page.evaluate(
                `auth.emailCode.verify('${EMAIL}', '${raceCode}')`
              );
              await exchangeHeld;
              const logoutCalls = backend.calls.filter((call) => call.includes('/logout')).length;
              const logout = page.evaluate(
                '(async () => { window.logoutStarted = true; return auth.signOut(); })()'
              );
              await page.waitForFunction('window.logoutStarted === true');
              expect(backend.calls.filter((call) => call.includes('/logout'))).toHaveLength(
                logoutCalls
              );
              releaseExchange(); // The real HttpOnly cookie arrives before the logout request.
              expect(await verification).toMatchObject({ error: { error: 'invalid_state' } });
              expect(await logout).toMatchObject({ error: null });
              expect(await page.evaluate('authEvents')).toEqual(['logout']);
              expect(await page.evaluate('auth.session.get()')).toMatchObject({
                data: null,
                error: null,
              });
              expect(await page.evaluate('auth.emailCode.getPendingVerification()')).toBeNull();
            }
            expect(backend.calls.some((call) => call.includes('/api/flow/'))).toBe(false);
            expect(backend.calls.some((call) => call.includes('/token'))).toBe(false);
          } finally {
            await browser.close();
          }
        },
        60_000
      );
      it('registers through the SDK with required screen fields and mandatory Human Verification', async () => {
        world.realHumanVerification = true;
        world.noExistingUser = true;
        const db = world.db as DatabaseAdapter;
        await db.execute(
          `INSERT INTO screens (id, tenant_id, screen_key, display_name, screen_kind, fields_json, is_active, is_system, created_at, updated_at)
        VALUES ('sdk-register', ?, 'sdk-register', 'Registration', 'registration', ?, 1, 0, 0, 0)`,
          [
            TENANT,
            JSON.stringify([
              {
                field: 'department',
                label: 'Department',
                required: true,
                block_type: 'identity_field',
              },
              {
                field: 'auth.email',
                label: 'Email',
                required: false,
                block_type: 'auth_widget',
                auth_method: 'mail_otp',
              },
              {
                field: 'bot',
                label: 'Verification',
                required: false,
                block_type: 'security_verification',
              },
            ]),
          ]
        );
        await installFlow(CLIENT_ID, {
          id: 'sdk-register-flow',
          kind: 'registration',
          steps: [
            {
              ...AUTH_STEP,
              component: 'registration_method_selector',
              config: { screen_ref: 'sdk-register' },
            },
            {
              id: 'code:step',
              source_node_id: 'code',
              component: 'screen',
              render: true,
              config: { screen_ref: 'code_input' },
            },
            OIDC_COMPLETION,
          ],
          edges: [
            ['auth', 'mail_otp', 'code'],
            ['code', 'submitted', 'complete'],
          ],
        });
        const backend = new Browser(runtimeHandlers, directHandlers, true);
        const proxyPath = path.resolve(
          __dirname,
          '../../../../../js-web/examples/service-flow/server.js'
        );
        const { proxyRequest } = (await import(proxyPath)) as {
          proxyRequest: (
            request: Request,
            options: {
              issuer: string;
              clientId: string;
              appOrigin: string;
              fetch: (url: URL, init: RequestInit) => Promise<Response>;
            }
          ) => Promise<Response>;
        };
        const { chromium } = await import('@playwright/test');
        const browser = await chromium.launch({ headless: true });
        try {
          const page = await browser.newPage();
          await page.route(`${ORIGIN}/**`, async (route) => {
            const req = route.request(),
              pathname = new URL(req.url()).pathname;
            if (req.method() === 'GET' && !pathname.startsWith('/authrim/')) {
              if (pathname === '/sdk.js')
                return route.fulfill({
                  contentType: 'text/javascript',
                  body: readFileSync(
                    path.resolve(__dirname, '../../../../../js-web/dist/authrim-web.umd.global.js'),
                    'utf8'
                  ),
                });
              if (pathname === '/forms.js')
                return route.fulfill({
                  contentType: 'text/javascript',
                  body: readFileSync(
                    path.resolve(__dirname, '../../../../../js-web/examples/service-flow/forms.js'),
                    'utf8'
                  ),
                });
              return route.fulfill({
                contentType: 'text/html',
                body: '<!doctype html><form></form><script src="/sdk.js"></script>',
              });
            }
            const request = new Request(req.url(), {
              method: req.method(),
              headers: req.headers(),
              body: req.postData(),
            });
            const response = pathname.startsWith('/authrim/')
              ? await proxyRequest(request, {
                  issuer: ORIGIN,
                  clientId: CLIENT_ID,
                  appOrigin: ORIGIN,
                  fetch: (url, init) => backend.request(new Request(url, init)),
                })
              : await backend.request(request);
            const headers = Object.fromEntries(response.headers);
            if (response.headers.getSetCookie().length)
              headers['set-cookie'] = response.headers.getSetCookie().join('\n');
            await route.fulfill({ status: response.status, headers, body: await response.text() });
          });
          await page.goto(ORIGIN);
          expect(
            await page.evaluate(`(async () => {
          window.auth = await AuthrimWeb.createAuthrim({ issuer: '${ORIGIN}', clientId: '${CLIENT_ID}', profile: 'cookie', serverSession: { flowEndpoint: '/authrim/runtime' } });
          window.forms = await import('/forms.js');
          window.current = (await auth.flow.start({ kind: 'registration' })).data;
          const r = await auth.emailCode.send('${EMAIL}', { type: 'signup', humanVerificationResponse: 'proof-missing-fields' });
          return r.error;
        })()`)
          ).toBeNull();
          expect(world.mail).toHaveLength(0);
          expect(world.createdUser).toBeUndefined();
          await page.evaluate(`forms.renderForm(document.querySelector('form'), current.step, {
          humanVerification: (_container, setResponse) => setResponse('proof-register'),
        })`);
          await page.locator('[name="department"]').fill('engineering');
          expect(
            await page.evaluate(`(async () => {
          const options = forms.readAuthenticationForm(document.querySelector('form'), current.step);
          const r = await auth.emailCode.send('${EMAIL}', { type: 'signup', ...options });
          return r.error;
        })()`)
          ).toBeNull();
          expect(world.mail).toHaveLength(1);
          expect(world.registrationInputs.at(-1)).toMatchObject({ department: 'engineering' });
          expect(world.createdUser).toBeDefined();
          const code = world.mail.at(-1)?.text.match(/\b(\d{6})\b/)?.[1];
          expect(
            await page.evaluate(
              "(async () => { const r = await auth.flow.submit({ selectedHandle: 'mail_otp' }); current = r.data; return r.error; })()"
            )
          ).toBeNull();
          expect(
            await page.evaluate(
              `(async () => { const r = await auth.emailCode.verify('${EMAIL}', '${code}'); return r.error ?? r.data.user.id; })()`
            )
          ).toMatchObject({ error: 'interaction_required' });
          expect(
            await page.evaluate("auth.flow.submit({selectedHandle:'submitted'})")
          ).toMatchObject({ data: { completed: true }, error: null });
          expect(await page.evaluate('auth.flow.get()')).toMatchObject({
            data: { completed: true },
            error: null,
          });
          expect(world.humanProofs).toContain('proof-register');
        } finally {
          await browser.close();
        }
      }, 60_000);
      it('completes an external SSO popup through the real cookie handoff and Flow handlers', async () => {
        world.socialEnabled = true;
        await installFlow(CLIENT_ID, {
          id: 'sdk-social-flow',
          kind: 'login',
          steps: [{ ...AUTH_STEP, config: { output_handles: ['facebook'] } }, OIDC_COMPLETION],
          edges: [['auth', 'facebook', 'complete']],
        });
        const backend = new Browser(runtimeHandlers, directHandlers, true);
        const { proxyRequest } = (await import(
          path.resolve(__dirname, '../../../../../js-web/examples/service-flow/server.js')
        )) as {
          proxyRequest: (
            request: Request,
            config: {
              issuer: string;
              clientId: string;
              appOrigin: string;
              fetch: (url: URL, init: RequestInit) => Promise<Response>;
            }
          ) => Promise<Response>;
        };
        const { chromium } = await import('@playwright/test');
        const browser = await chromium.launch({ headless: true });
        try {
          const context = await browser.newContext();
          const page = await context.newPage();
          let handoffs = 0;
          await context.route(`${ORIGIN}/**`, async (route) => {
            const request = route.request();
            const url = new URL(request.url());
            if (url.pathname === '/sdk.js')
              return route.fulfill({
                contentType: 'text/javascript',
                body: readFileSync(
                  path.resolve(__dirname, '../../../../../js-web/dist/authrim-web.umd.global.js'),
                  'utf8'
                ),
              });
            if (url.pathname === '/auth/external/facebook/start') {
              const state = url.searchParams.get('state');
              const interaction = url.searchParams.get('runtime_interaction_id');
              expect(state).toBeTruthy();
              expect(interaction).toBeTruthy();
              const sessionId = existingSession(0);
              const session = world.sessions.get(sessionId);
              if (session)
                session.data = {
                  amr: ['external_idp'],
                  runtime_interaction_id: interaction,
                  external_provider_id: 'facebook',
                };
              const token = crypto.randomUUID();
              const store = world.challenges as {
                storeChallengeRpc: (value: Record<string, unknown>) => Promise<void>;
              };
              await store.storeChallengeRpc({
                id: `handoff:${token}`,
                tenantId: TENANT,
                type: 'handoff',
                userId: 'user_existing',
                challenge: sessionId,
                ttl: 30,
                metadata: {
                  client_id: CLIENT_ID,
                  state,
                  aud: 'handoff',
                  attempt_interaction_id: interaction,
                  provider_id: 'facebook',
                  created_at: Date.now(),
                },
              });
              const target = new URL(String(url.searchParams.get('redirect_uri')));
              target.searchParams.set('handoff_token', token);
              target.searchParams.set('state', String(state));
              return route.fulfill({
                contentType: 'text/html',
                body: `<script>location.replace(${JSON.stringify(target.href)})</script>`,
              });
            }
            if (url.pathname === '/auth/callback/popup')
              return route.fulfill({
                contentType: 'text/html',
                body: `<script>
            const p=new URLSearchParams(location.search);
            opener.postMessage({type:'authrim:social:callback',handoff_token:p.get('handoff_token'),state:p.get('state')},location.origin);
          </script>`,
              });
            if (url.pathname === '/handoff/verify') {
              const response = await backend.request(
                new Request(request.url(), {
                  method: request.method(),
                  headers: request.headers(),
                  body: request.postData(),
                })
              );
              return route.fulfill({
                status: response.status,
                headers: Object.fromEntries(response.headers),
                body: await response.text(),
              });
            }
            if (url.pathname.startsWith('/authrim/')) {
              if (url.pathname === '/authrim/session/exchange') {
                handoffs++;
                const payload = request.postDataJSON() as Record<string, unknown>;
                expect(typeof payload.direct_auth_artifact).toBe('string');
              }
              const incoming = new Request(request.url(), {
                method: request.method(),
                headers: request.headers(),
                body: request.postData(),
              });
              const response = await proxyRequest(incoming, {
                issuer: ORIGIN,
                clientId: CLIENT_ID,
                appOrigin: ORIGIN,
                fetch: (target, init) => backend.request(new Request(target, init)),
              });
              const headers = Object.fromEntries(response.headers);
              const cookies = response.headers.getSetCookie();
              if (cookies.length) headers['set-cookie'] = cookies.join('\n');
              return route.fulfill({
                status: response.status,
                headers,
                body: await response.text(),
              });
            }
            return route.fulfill({
              contentType: 'text/html',
              body: '<script src="/sdk.js"></script>',
            });
          });
          await page.goto(ORIGIN);
          const result = await page.evaluate(`(async()=>{
          window.auth=await AuthrimWeb.createAuthrim({issuer:'${ORIGIN}',clientId:'${CLIENT_ID}',profile:'cookie',serverSession:{flowEndpoint:'/authrim/runtime'}});
          return auth.social.loginWithPopup('facebook');
        })()`);
          expect(result).toMatchObject({ error: null, data: { user: { id: 'user_existing' } } });
          expect(handoffs).toBe(1);
          expect(await page.evaluate('auth.flow.get()')).toMatchObject({
            data: { completed: true },
            error: null,
          });
          expect(backend.calls.some((call) => call.includes('/handoff/verify -> 200'))).toBe(true);
          expect(backend.calls.some((call) => call.includes('/token'))).toBe(false);
          expect(await page.evaluate('auth.signOut()')).toMatchObject({ error: null });
          expect(await page.evaluate('auth.session.get()')).toMatchObject({
            data: null,
            error: null,
          });
        } finally {
          await browser.close();
        }
      }, 60000);
      // Complements the real-handler cases above with actual Web Locks and distinct tab stores.
      it('rejects a delayed OAuth callback after another tab logs out shared localStorage', async () => {
        const { chromium } = await import('@playwright/test');
        const browser = await chromium.launch({ headless: true });
        try {
          const context = await browser.newContext();
          let release!: () => void, entered!: () => void;
          const held = new Promise<void>((resolve) => {
            release = resolve;
          });
          const reached = new Promise<void>((resolve) => {
            entered = resolve;
          });
          await context.route(`${ORIGIN}/**`, async (route) => {
            const pathname = new URL(route.request().url()).pathname;
            if (pathname === '/sdk.js')
              return route.fulfill({
                contentType: 'text/javascript',
                body: readFileSync(
                  path.resolve(__dirname, '../../../../../js-web/dist/authrim-web.umd.global.js'),
                  'utf8'
                ),
              });
            if (pathname === '/.well-known/openid-configuration')
              return route.fulfill({
                json: {
                  issuer: ORIGIN,
                  authorization_endpoint: `${ORIGIN}/authorize`,
                  token_endpoint: `${ORIGIN}/token`,
                  response_types_supported: ['code'],
                  subject_types_supported: ['public'],
                  id_token_signing_alg_values_supported: ['ES256'],
                  code_challenge_methods_supported: ['S256'],
                  dpop_signing_alg_values_supported: ['ES256'],
                },
              });
            if (pathname === '/token') {
              expect(route.request().headers().dpop).toBeTruthy();
              entered();
              await held;
              return route.fulfill({
                json: { access_token: 'delayed-access', token_type: 'DPoP', expires_in: 3600 },
              });
            }
            if (pathname.endsWith('/logout')) return route.fulfill({ json: { success: true } });
            return route.fulfill({
              contentType: 'text/html',
              body: '<script src="/sdk.js"></script>',
            });
          });
          const first = await context.newPage(),
            second = await context.newPage();
          await Promise.all([first.goto(ORIGIN), second.goto(ORIGIN)]);
          const initialize = `(async()=>{
          window.auth = await AuthrimWeb.createAuthrim({issuer:'${ORIGIN}',clientId:'${CLIENT_ID}',scopes:['profile'],redirectUri:'${ORIGIN}/callback',storage:{storage:'localStorage'}});
          window.events=[];auth.on('auth:login',()=>events.push('login'));
        })()`;
          await Promise.all([first.evaluate(initialize), second.evaluate(initialize)]);
          await first.evaluate(`(async()=>{
          const {url}=await auth.oauth.buildAuthorizationUrl();
          window.pending=auth.handleCallback('${ORIGIN}/callback?code=held&state='+new URL(url).searchParams.get('state'));
        })()`);
          await reached;
          expect(await second.evaluate('auth.signOut()')).toMatchObject({ error: null });
          release();
          expect(await first.evaluate('pending')).toMatchObject({
            error: { error: 'invalid_state' },
          });
          expect(await first.evaluate('events')).toEqual([]);
          expect(await first.evaluate('auth.authorization.get()')).toMatchObject({
            data: null,
            error: null,
          });
          expect(await second.evaluate('auth.authorization.get()')).toMatchObject({
            data: null,
            error: null,
          });
        } finally {
          await browser.close();
        }
      }, 60_000);
    }
  );
});
