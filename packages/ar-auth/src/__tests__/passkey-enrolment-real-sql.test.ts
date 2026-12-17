/**
 * The passkey enrolment link endpoints (`/api/v1/auth/passkey-enrolment/*`) on real SQLite
 * databases built from the migrations (the account's Core and PII databases), with a real
 * challenge store. Fakes: the account route resolution (attaching the account's databases as the
 * real resolver does), the rate limiter's counter, WebAuthn's cryptographic verification and the
 * route publication.
 *
 * The cross-type cases at the end check that a challenge of one registration kind cannot finish a
 * registration of the other: Direct Auth's signed-in registration and the enrolment link's.
 */
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CanonicalRuntimeUserStore,
  generateEnrolmentToken,
  hashEnrolmentToken,
  issueEnrolmentLink,
  passkeyRouteOperationId,
  passkeyRouteOutboxId,
  readAccountGateSnapshot,
  readEnrolmentLink,
  revokeEnrolmentLink,
  type EnrolmentRouteOutboxInput,
  type Env,
} from '@authrim/ar-lib-core';
import { ChallengeStore } from '../../../ar-lib-core/dist/durable-objects/ChallengeStore';
import { adapterOver, count, migrate, type RealSqlAdapter } from './helpers/real-sql';

const TENANT = 'default';
const USER = 'user_enrol';
const EMAIL = 'enrol@example.com';
const LOGIN = 'https://login.example.com';
const API = 'https://auth.example.com';
const RP_ID = 'login.example.com';
const CREDENTIAL_ID = 'ZW5yb2xtZW50LWNyZWRlbnRpYWw';

const world = vi.hoisted(() => {
  const state: {
    core: unknown;
    pii: unknown;
    challenges: unknown;
    minIssuedAtMs: number;
    sessionReads: number;
    verifyFails: boolean;
    routeError: string | null;
  } = {
    core: undefined,
    pii: undefined,
    challenges: undefined,
    minIssuedAtMs: 0,
    sessionReads: 0,
    verifyFails: false,
    routeError: null,
  };
  return state;
});

/** The fields of an answer the cases read. */
interface Answer {
  error?: string;
  error_description?: string;
  status?: string;
  challengeId: string;
  options: Record<string, unknown> & { excludeCredentials?: unknown };
}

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

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  const attach = async (c: { set(key: string, value: unknown): void }, id: string) => {
    const userId = id.replace(/^account:/u, '');
    if (world.routeError) throw new Error(world.routeError);
    const exists = await (world.core as RealSqlAdapter).queryOne(
      'SELECT 1 AS found FROM identity_accounts WHERE tenant_id = ? AND user_id = ?',
      [TENANT, userId]
    );
    if (!exists) throw new Error('account_data_route_not_found');
    const context = {
      tenantId: TENANT,
      accountId: `account:${userId}`,
      legacyUserId: userId,
      membership: { routeProjection: {} },
      coreDb: world.core,
      piiDb: world.pii,
      coreBindingRef: 'TDB_USERS_1',
      piiBindingRef: 'TDB_PII_1',
      coreResidencyPartition: 'default',
      piiResidencyPartition: 'default',
      accountRouteGeneration: 1,
      userCacheScope: { storageProfileId: 't', sourceGeneration: 't', schemaVersion: 't' },
      piiCacheMode: 'disabled',
    };
    c.set('accountDataContext', context);
    return context;
  };
  const sessionRead = () => {
    world.sessionReads += 1;
    throw new Error('session_store_must_not_be_read');
  };
  return {
    ...actual,
    getChallengeStoreByChallengeId: vi.fn(async () => world.challenges),
    getChallengeStoreByUserId: vi.fn(async () => world.challenges),
    getSessionStoreBySessionId: vi.fn(sessionRead),
    getSessionStoreForNewSession: vi.fn(sessionRead),
    resolveAccountDataContextFromHono: vi.fn(attach),
    resolveEnrolmentMinIssuedAtMs: vi.fn(async () => world.minIssuedAtMs),
  };
});

vi.mock('@simplewebauthn/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@simplewebauthn/server')>()),
  verifyRegistrationResponse: vi.fn(async () => {
    if (world.verifyFails) throw new Error('verification failed');
    return {
      verified: true,
      registrationInfo: {
        credential: { id: CREDENTIAL_ID, publicKey: new Uint8Array([1, 2, 3]), counter: 0 },
        aaguid: '00000000-0000-0000-0000-000000000000',
      },
    };
  }),
}));

import { verifyRegistrationResponse } from '@simplewebauthn/server';
import { mountPasskeyEnrolmentRoutes } from '../passkey-enrolment';
import { accountProvisionerPublication } from '../passkey-enrolment-publication';
import { directPasskeyRegisterFinishHandler } from '../direct-auth';

let core: RealSqlAdapter;
let pii: RealSqlAdapter;
let counters: Map<string, number>;
let published: Array<Record<string, unknown>>;
let publishAnswer: 'published' | 'pending' | 'throw';
let logs: string[];

function rateLimiter(options: { denyStrict?: boolean } = {}) {
  return {
    idFromName: (name: string) => ({ name }),
    get: () => ({
      incrementRpc: async (key: string, config: { maxRequests: number; windowSeconds: number }) => {
        const current = (counters.get(key) ?? 0) + 1;
        counters.set(key, current);
        const counted = key.includes(':auth_passkey_enrolment_link:');
        const allowed = counted
          ? current <= config.maxRequests
          : !(options.denyStrict && key.includes(':auth_passkey_enrolment:'));
        return { allowed, current, limit: config.maxRequests, resetAt: Date.now() + 60_000 };
      },
    }),
  };
}

/** A publication that builds the row as the account directory does, from the account route. */
function publication() {
  return {
    prepare: vi.fn(
      async (input: {
        tenantId: string;
        passkeyId: string;
      }): Promise<EnrolmentRouteOutboxInput> => {
        const account = await readAccountGateSnapshot(core, input.tenantId, USER);
        const now = Math.floor(Date.now() / 1000);
        return {
          id: passkeyRouteOutboxId(input.passkeyId),
          operationId: passkeyRouteOperationId(input.passkeyId),
          routeGeneration: account!.accountRouteGeneration,
          routeSchemaVersion: 1,
          hmacKeyGeneration: 1,
          payloadJson: JSON.stringify({ passkeyId: input.passkeyId }),
          createdAtSeconds: now,
          updatedAtSeconds: now,
        };
      }
    ),
    publish: vi.fn(async (input: Record<string, unknown>) => {
      published.push(input);
      if (publishAnswer === 'throw') throw new Error('account_directory_unavailable');
      return publishAnswer;
    }),
  };
}

function env(overrides: Record<string, unknown> = {}): Env {
  const kv = { get: async () => null };
  return {
    UI_URL: `${LOGIN}/`,
    ISSUER_URL: API,
    // Single-tenant, with the login UI on its own host: the tenant's login page is UI_URL.
    LOGIN_UI_EXECUTION_HOST_MODE: 'dedicated',
    ALLOWED_ORIGINS: LOGIN,
    SETTINGS: kv,
    AUTHRIM_CONFIG: kv,
    RATE_LIMITER: rateLimiter(),
    PASSKEY_ENROLMENT_PUBLICATION: publication(),
    ...overrides,
  } as unknown as Env;
}

function app(options: { routed?: boolean } = {}) {
  const hono = new Hono<{ Bindings: Env }>();
  hono.use('*', async (c, next) => {
    const context = c as unknown as { set(key: string, value: unknown): void };
    context.set('tenantId', TENANT);
    context.set('tenantMetadataContext', {
      tenantId: TENANT,
      coreDb: core,
      route:
        options.routed === false
          ? {}
          : { allocationScope: 'shared_pool', bindingRef: 'TDB_TENANT_CORE', ownerTenantId: null },
    });
    await next();
  });
  mountPasskeyEnrolmentRoutes(hono);
  return hono;
}

async function call(
  path: 'options' | 'verify' | 'status',
  body: unknown,
  options: { env?: Env; headers?: Record<string, string>; routed?: boolean } = {}
) {
  const response = await app({ routed: options.routed }).request(
    `${API}/api/v1/auth/passkey-enrolment/${path}`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin: LOGIN, ...options.headers },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    },
    options.env ?? env()
  );
  return {
    response,
    status: response.status,
    json: await response.json<Answer>(),
  };
}

async function seedUser(userId = USER): Promise<void> {
  await new CanonicalRuntimeUserStore({
    coreAdapter: core,
    piiAdapter: pii,
    tenantId: TENANT,
  }).syncUser({
    userId,
    email: userId === USER ? EMAIL : `${userId}@example.com`,
    name: 'Enrol User',
    active: true,
    emailVerified: true,
    userType: 'end_user',
    sourceRef: 'test',
    piiFields: { email: true, name: true },
    sensitiveValues: { email: EMAIL, name: 'Enrol User' },
  });
  core.raw
    .prepare(
      `UPDATE identity_accounts SET directory_publication_state = 'active'
        WHERE tenant_id = ? AND user_id = ?`
    )
    .run(TENANT, userId);
}

async function issue(
  overrides: { allowAdditional?: boolean; loginOrigin?: string; ttlSeconds?: number } = {}
): Promise<string> {
  const token = generateEnrolmentToken();
  const account = await readAccountGateSnapshot(core, TENANT, USER);
  const result = await issueEnrolmentLink(core, {
    tenantId: TENANT,
    userId: USER,
    operationId: `issue-${crypto.randomUUID()}`,
    now: Date.now(),
    ttlSeconds: overrides.ttlSeconds ?? 3600,
    tokenSha256: await hashEnrolmentToken(token),
    issuedBy: 'admin-1',
    issuerEnvironmentId: 'env-1',
    allowAdditional: overrides.allowAdditional ?? false,
    loginOrigin: overrides.loginOrigin ?? LOGIN,
    rpId: RP_ID,
    observed: { account: account!, link: await readEnrolmentLink(core, TENANT, USER) },
  });
  if (!result.ok) throw new Error(`issue refused: ${result.reason}`);
  return token;
}

const credential = {
  id: CREDENTIAL_ID,
  rawId: CREDENTIAL_ID,
  type: 'public-key',
  response: { clientDataJSON: 'e30', attestationObject: 'e30', transports: ['internal'] },
  clientExtensionResults: {},
};

async function options(token: string, init: Parameters<typeof call>[2] = {}) {
  return call('options', { userId: USER, token }, init);
}

async function verify(token: string, challengeId: string, init: Parameters<typeof call>[2] = {}) {
  return call('verify', { userId: USER, token, challengeId, credential }, init);
}

const passkeys = () =>
  count(
    core.raw,
    'SELECT COUNT(*) AS n FROM passkeys WHERE tenant_id = ? AND user_id = ?',
    TENANT,
    USER
  );
const linkStatus = async () => (await readEnrolmentLink(core, TENANT, USER))?.status;

beforeEach(async () => {
  core = adapterOver(migrate('core'));
  pii = adapterOver(migrate('pii'));
  world.core = core;
  world.pii = pii;
  world.challenges = new ChallengeStore(memoryDurableObjectState() as never, {} as never);
  world.minIssuedAtMs = 0;
  world.sessionReads = 0;
  world.verifyFails = false;
  world.routeError = null;
  counters = new Map();
  published = [];
  publishAnswer = 'published';
  logs = [];
  for (const method of ['log', 'info', 'warn', 'error', 'debug'] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
      logs.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' '));
    });
  }
  await seedUser();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('passkey enrolment: options', () => {
  it('answers the registration options for the link holder, with no-store and no referrer', async () => {
    const token = await issue();
    const { response, status, json } = await options(token);
    expect(status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(json.challengeId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(json.options).toMatchObject({
      rp: { id: RP_ID, name: 'Authrim' },
      user: { name: EMAIL, displayName: 'Enrol User' },
      attestation: 'none',
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
  });

  it('answers the same 404 for an unknown user, no link, a wrong token and an unreadable link', async () => {
    const token = await issue();
    await seedUser('user_without_link');
    const answers = [
      await call('options', { userId: 'user_unknown', token }),
      await call('options', { userId: 'user_without_link', token }),
      await options(generateEnrolmentToken()),
      await options('not-a-token'),
      await call('options', { userId: 'bad user id', token }),
    ];
    core.raw.prepare(`UPDATE core_coordination_state SET value_json = '{"v":9}'`).run();
    answers.push(await options(token));
    for (const answer of answers) {
      expect(answer.status).toBe(404);
      expect(answer.json).toEqual({
        error: 'enrolment_link_invalid',
        error_description: 'The link is not valid.',
      });
    }
  });

  it('refuses unknown keys and a malformed body', async () => {
    const token = await issue();
    expect((await call('options', { userId: USER, token, extra: 1 })).json.error).toBe(
      'invalid_request'
    );
    expect((await call('options', '{')).status).toBe(400);
    expect((await call('options', { userId: USER })).status).toBe(400);
  });

  it('tells a revoked, expired, fenced or used link only to its token holder', async () => {
    const token = await issue();
    world.minIssuedAtMs = Date.now() + 60_000;
    expect((await options(token)).json.error).toBe('enrolment_link_expired');
    world.minIssuedAtMs = 0;
    const revokedLink = await revokeEnrolmentLink(core, {
      tenantId: TENANT,
      userId: USER,
      operationId: 'revoke-1',
      now: Date.now(),
    });
    expect(revokedLink.ok).toBe(true);
    const revoked = await options(token);
    expect(revoked.status).toBe(410);
    expect(revoked.json.error).toBe('enrolment_link_revoked');
    expect((await options(generateEnrolmentToken())).status).toBe(404);
  });

  it('refuses a user who already has a passkey unless the link allows another', async () => {
    const token = await issue();
    core.raw
      .prepare(
        `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, rp_id, public_key, counter,
           created_at) VALUES ('existing', ?, ?, 'ZXhpc3Rpbmc', ?, 'pk', 0, 1)`
      )
      .run(TENANT, USER, RP_ID);

    expect((await options(token)).json.error).toBe('user_already_has_passkey');
    const another = await issue({ allowAdditional: true });
    const answer = await options(another);
    expect(answer.status).toBe(200);
    expect(answer.json.options.excludeCredentials).toEqual([
      expect.objectContaining({ id: 'ZXhpc3Rpbmc' }),
    ]);
  });

  it('refuses a link issued for another login page, and a request from another origin', async () => {
    const token = await issue({ loginOrigin: 'https://other-login.example.com' });
    expect((await options(token)).json.error).toBe('webauthn_origin_mismatch');
    const good = await issue();
    const foreign = await options(good, { headers: { origin: 'https://evil.example' } });
    expect(foreign.status).toBe(403);
    expect(foreign.response.headers.get('cache-control')).toBe('no-store');
    expect((await options(good, { headers: { origin: '' } })).status).toBe(403);
  });

  it('refuses an inactive account with 409', async () => {
    const token = await issue();
    core.raw.prepare(`UPDATE identity_accounts SET lifecycle_state = 'suspended'`).run();
    expect((await options(token)).json.error).toBe('account_not_active');
  });

  it('ignores session and admin cookies: nothing reads a session', async () => {
    const token = await issue();
    const answer = await options(token, {
      headers: { cookie: 'authrim_session=s1; authrim_admin_session=a1; __Host-admin=a2' },
    });
    expect(answer.status).toBe(200);
    expect(world.sessionReads).toBe(0);
  });

  it('charges the per-link limit only once the token matched', async () => {
    const token = await issue();
    // Wrong tokens from anyone who knows the user id do not use up the holder's attempts.
    for (let attempt = 0; attempt < 10; attempt += 1)
      expect((await options(generateEnrolmentToken())).status).toBe(404);
    expect((await options(token)).status).toBe(200);
  });

  it('limits each link to 10 attempts per 10 minutes, and a re-issued link starts afresh', async () => {
    const token = await issue();
    for (let attempt = 0; attempt < 10; attempt += 1)
      expect((await options(token)).status).toBe(200);
    const limited = await options(token);
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe('rate_limit_exceeded');
    const reissued = await issue();
    expect((await options(reissued)).status).toBe(200);
  });

  it('charges verify against the same per-link budget, before the challenge is consumed', async () => {
    const token = await issue();
    const { json: started } = await options(token);
    for (let attempt = 0; attempt < 9; attempt += 1)
      expect((await options(token)).status).toBe(200);
    const limited = await verify(token, started.challengeId);
    expect(limited.status).toBe(429);
    expect(await linkStatus()).toBe('issued');
    // The refused attempt left the challenge in place.
    counters.clear();
    expect((await verify(token, started.challengeId)).status).toBe(201);
  });

  it('answers the same 404 for an account the AWS data ports refuse as not active', async () => {
    const token = await issue();
    world.routeError = 'account_data_destination_account_inactive';
    for (const attempt of [token, generateEnrolmentToken()]) {
      const answer = await options(attempt);
      expect(answer.status).toBe(404);
      expect(answer.json.error).toBe('enrolment_link_invalid');
    }
    expect((await call('status', { userId: USER, token })).status).toBe(404);
  });

  it('refuses a link issued before a suspension and re-activation, with 410', async () => {
    const token = await issue();
    const transition = (state: string, version: number) =>
      core.raw
        .prepare('UPDATE identity_accounts SET lifecycle_state = ?, metadata_json = ?')
        .run(state, JSON.stringify({ status: state, lifecycle_version: version }));
    transition('suspended', 2);
    expect((await options(token)).json.error).toBe('account_not_active');
    transition('active', 3);
    for (const answer of [await options(token), await call('status', { userId: USER, token })]) {
      expect(answer.status).toBe(410);
      expect(answer.json.error).toBe('enrolment_link_revoked');
    }
    // A write that leaves the metadata alone does not end a link.
    const fresh = await issue();
    core.raw.prepare('UPDATE identity_accounts SET last_login_at = ?').run(Date.now());
    expect((await options(fresh)).status).toBe(200);
    expect((await call('status', { userId: USER, token: fresh })).json).toEqual({
      status: 'issued',
    });
  });

  it("checks the tenant's own login origin, not the deployment-wide UI_URL", async () => {
    const tenantLogin = 'https://signin.tenant.example';
    const settings = {
      get: async (key: string) =>
        key === `settings:tenant:${TENANT}:tenant`
          ? JSON.stringify({ 'tenant.ui_base_url': tenantLogin })
          : null,
    };
    const tenantEnv = env({ SETTINGS: settings, ALLOWED_ORIGINS: `${LOGIN},${tenantLogin}` });
    const token = await issue({ loginOrigin: tenantLogin });
    const accepted = await options(token, { env: tenantEnv, headers: { origin: tenantLogin } });
    expect(accepted.status).toBe(200);
    // The deployment-wide login page is another origin for this tenant.
    expect((await options(token, { env: tenantEnv })).status).toBe(403);
  });

  it('answers 429 when the strict limiter refuses, and 503 without an atomic limiter', async () => {
    const token = await issue();
    expect(
      (await options(token, { env: env({ RATE_LIMITER: rateLimiter({ denyStrict: true }) }) }))
        .status
    ).toBe(429);
    expect((await options(token, { env: env({ RATE_LIMITER: undefined }) })).status).toBe(503);
  });

  it('answers 503 where accounts are not routed, without a publication, or without a login origin', async () => {
    const token = await issue();
    const expected = { error: 'enrolment_unavailable' };
    expect((await options(token, { routed: false })).json).toMatchObject(expected);
    expect(
      (await options(token, { env: env({ PASSKEY_ENROLMENT_PUBLICATION: undefined }) })).json
    ).toMatchObject(expected);
    for (const UI_URL of [undefined, 'not a url'])
      expect(
        (await options(token, { env: env({ UI_URL, ISSUER_URL: undefined }) })).json
      ).toMatchObject(expected);
  });

  it('takes the AWS ingress evidence instead of the request headers', async () => {
    const token = await issue();
    const aws = env({
      AUTH_RUNTIME_PORTS: {
        rateLimit: { check: async () => ({ allowed: true, remaining: 9, resetAt: 0 }) },
      },
    });
    const evidence = JSON.stringify({ kind: 'present', origin: LOGIN, source: 'origin' });
    expect(
      (await options(token, { env: aws, headers: { 'x-authrim-presented-origin': evidence } }))
        .status
    ).toBe(200);
    // The request's own Origin is not evidence on AWS.
    expect((await options(token, { env: aws })).status).toBe(403);
  });
});

describe('passkey enrolment: verify and status', () => {
  it('registers the passkey, consumes the link and answers 201 ready once published', async () => {
    const token = await issue();
    const { json: started } = await options(token);
    const finished = await verify(token, started.challengeId);
    expect(finished.status).toBe(201);
    expect(finished.json).toEqual({ status: 'ready' });
    expect(finished.response.headers.get('cache-control')).toBe('no-store');
    expect(vi.mocked(verifyRegistrationResponse)).toHaveBeenCalledWith(
      expect.objectContaining({
        expectedOrigin: LOGIN,
        expectedRPID: RP_ID,
        requireUserVerification: true,
      })
    );
    expect(await linkStatus()).toBe('consumed');
    const row = core.raw.prepare('SELECT * FROM passkeys WHERE user_id = ?').get(USER) as Record<
      string,
      unknown
    >;
    expect(row).toMatchObject({
      credential_id: CREDENTIAL_ID,
      rp_id: RP_ID,
      public_key: 'AQID',
      device_name: 'Enrolment link passkey',
      transports: '["internal"]',
    });
    expect(published).toEqual([
      expect.objectContaining({
        tenantId: TENANT,
        accountId: `account:${USER}`,
        userId: USER,
        passkeyId: row.id,
        credentialId: CREDENTIAL_ID,
        rpId: RP_ID,
      }),
    ]);
    // A second use of the link and of the challenge.
    expect((await options(token)).json.error).toBe('enrolment_link_used');
    expect((await verify(token, started.challengeId)).json.error).toBe('challenge_invalid');
  });

  it('answers 202 pending when the publication is left to the routing job, or fails', async () => {
    for (const answer of ['pending', 'throw'] as const) {
      publishAnswer = answer;
      // The previous registration's passkey is gone and its route published: a new link may be issued.
      core.raw.prepare('DELETE FROM passkeys').run();
      core.raw.prepare(`UPDATE core_event_outbox SET status = 'succeeded'`).run();
      const token = await issue();
      const { json: started } = await options(token);
      const finished = await verify(token, started.challengeId);
      expect(finished.status).toBe(202);
      expect(finished.json).toEqual({ status: 'pending' });
    }
  });

  it('answers status issued, then pending, then ready after it publishes the route again', async () => {
    const token = await issue();
    expect((await call('status', { userId: USER, token })).json).toEqual({ status: 'issued' });
    publishAnswer = 'pending';
    const { json: started } = await options(token);
    await verify(token, started.challengeId);
    expect((await call('status', { userId: USER, token })).json).toEqual({ status: 'pending' });
    expect(published).toHaveLength(2);
    publishAnswer = 'published';
    expect((await call('status', { userId: USER, token })).json).toEqual({ status: 'ready' });
    expect(published).toHaveLength(3);
    // Once the row succeeded, status answers ready without publishing.
    core.raw.prepare(`UPDATE core_event_outbox SET status = 'succeeded'`).run();
    expect((await call('status', { userId: USER, token })).json).toEqual({ status: 'ready' });
    expect(published).toHaveLength(3);
    expect((await call('status', { userId: USER, token: generateEnrolmentToken() })).status).toBe(
      404
    );
  });

  it('answers 503 and consumes nothing when no publication is attached', async () => {
    const token = await issue();
    const { json: started } = await options(token);
    const refused = await verify(token, started.challengeId, {
      env: env({ PASSKEY_ENROLMENT_PUBLICATION: undefined, ACCOUNT_PROVISIONER: {} }),
    });
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('enrolment_unavailable');
    expect(await linkStatus()).toBe('issued');
    expect(passkeys()).toBe(0);
    // The challenge was not consumed either: the same ceremony still completes.
    expect((await verify(token, started.challengeId)).status).toBe(201);
  });

  it('refuses a failed verification, a wrong token and an unknown challenge', async () => {
    const token = await issue();
    const { json: started } = await options(token);
    expect((await verify(generateEnrolmentToken(), started.challengeId)).status).toBe(404);
    const { json: again } = await options(token);
    world.verifyFails = true;
    expect((await verify(token, again.challengeId)).json.error).toBe(
      'webauthn_verification_failed'
    );
    world.verifyFails = false;
    expect((await verify(token, crypto.randomUUID())).json.error).toBe('challenge_invalid');
    expect(await linkStatus()).toBe('issued');
    expect(passkeys()).toBe(0);
  });

  it('refuses a link re-issued after the ceremony started, and an account changed since', async () => {
    const token = await issue();
    const { json: started } = await options(token);
    core.raw
      .prepare(`UPDATE identity_accounts SET metadata_json = '{"status":"active","x":1}'`)
      .run();
    // Any rewrite of the account's metadata (as every lifecycle transition makes) ends the link.
    expect((await verify(token, started.challengeId)).json.error).toBe('enrolment_link_revoked');
    const replaced = await issue();
    const { json: next } = await options(replaced);
    await issue();
    expect((await verify(replaced, next.challengeId)).status).toBe(404);
    expect(passkeys()).toBe(0);
  });

  it('refuses a credential already registered to another user', async () => {
    await seedUser('user_other');
    core.raw
      .prepare(
        `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, rp_id, public_key, counter,
           created_at) VALUES ('other', ?, 'user_other', ?, ?, 'pk', 0, 1)`
      )
      .run(TENANT, CREDENTIAL_ID, RP_ID);
    const token = await issue();
    const { json: started } = await options(token);
    const refused = await verify(token, started.challengeId);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe('credential_already_registered');
    expect(await linkStatus()).toBe('issued');
  });

  it('never logs the token, its hash or the link', async () => {
    const token = await issue();
    const hash = await hashEnrolmentToken(token);
    const { json: started } = await options(token);
    publishAnswer = 'throw';
    await verify(token, started.challengeId);
    await call('status', { userId: USER, token });
    await options(token);
    await options(`${token.slice(0, -1)}x`);
    const text = logs.join('\n');
    expect(text).not.toContain(token);
    expect(text).not.toContain(hash);
    expect(text).not.toContain('/enroll/passkey');
  });
});

describe('the Cloudflare publication over the account provisioner', () => {
  it('prepares and publishes with the idempotency key a Direct Auth registration would use', async () => {
    const calls: Array<Record<string, unknown>> = [];
    const provisioner = {
      prepareAuthPasskeyRoute: vi.fn(async (input: Record<string, unknown>) => {
        calls.push(input);
        return { id: 'row' } as unknown as EnrolmentRouteOutboxInput;
      }),
      publishAuthPasskeyRoute: vi.fn(async (input: Record<string, unknown>) => {
        calls.push(input);
        return {
          status: 202,
          operationId: input.operationId as string,
          accountId: input.accountId as string,
        };
      }),
    };
    const port = accountProvisionerPublication(provisioner as never);
    const route = {
      tenantId: TENANT,
      accountId: `account:${USER}`,
      userId: USER,
      passkeyId: 'enrol-0123456789abcdef0123456789abcdef',
      credentialId: CREDENTIAL_ID,
      rpId: RP_ID,
    };
    await port.prepare(route);
    expect(await port.publish(route)).toBe('pending');
    expect(calls[0]).toEqual(calls[1]);
    expect(calls[0]).toMatchObject({
      schemaVersion: 1,
      operationId: 'passkey-route-enrol-0123456789abcdef0123456789abcdef',
      idempotencyKey: expect.stringMatching(/^auth-passkey-route:[0-9a-f]{64}$/u) as unknown,
    });
    provisioner.publishAuthPasskeyRoute.mockResolvedValueOnce({
      status: 201,
      operationId: 'another',
      accountId: route.accountId,
    });
    await expect(port.publish(route)).rejects.toThrow('passkey_route_publication_result_invalid');
  });

  it('is what the endpoints use when the runtime supplies none', async () => {
    const token = await issue();
    const port = publication();
    const provisioner = {
      prepareAuthPasskeyRoute: vi.fn(async (input: { tenantId: string; passkeyId: string }) =>
        port.prepare(input)
      ),
      publishAuthPasskeyRoute: vi.fn(async (input: { operationId: string; accountId: string }) => ({
        status: 201,
        operationId: input.operationId,
        accountId: input.accountId,
      })),
    };
    const cloudflare = env({
      PASSKEY_ENROLMENT_PUBLICATION: undefined,
      ACCOUNT_PROVISIONER: provisioner,
    });
    const { json: started } = await options(token, { env: cloudflare });
    expect((await verify(token, started.challengeId, { env: cloudflare })).status).toBe(201);
    expect(provisioner.prepareAuthPasskeyRoute).toHaveBeenCalledTimes(1);
    expect(provisioner.publishAuthPasskeyRoute).toHaveBeenCalledTimes(1);
  });
});

describe('challenges of the two passkey registrations do not cross', () => {
  const store = () => world.challenges as ChallengeStore;

  it('refuses an enrolment verify whose challenge was stored as a Direct Auth registration', async () => {
    const token = await issue();
    const challengeId = crypto.randomUUID();
    await store().storeChallengeRpc({
      id: `end_user_passkey_enrolment:${challengeId}`,
      tenantId: TENANT,
      type: 'direct_passkey_register',
      userId: USER,
      challenge: 'Y2hhbGxlbmdl',
      ttl: 300,
      metadata: { tenantId: TENANT, userId: USER },
    });
    const refused = await verify(token, challengeId);
    expect(refused.status).toBe(400);
    expect(refused.json.error).toBe('challenge_invalid');
    expect(await linkStatus()).toBe('issued');
  });

  it('refuses a Direct Auth registration finish whose challenge is an enrolment challenge', async () => {
    const token = await issue();
    const { json: started } = await options(token);
    const verifications = vi.mocked(verifyRegistrationResponse).mock.calls.length;
    // Direct Auth's finish looks the challenge id up in its own map: an enrolment id is unknown.
    const hono = new Hono<{ Bindings: Env }>();
    hono.use('*', async (c, next) => {
      (c as unknown as { set(key: string, value: unknown): void }).set('tenantId', TENANT);
      await next();
    });
    hono.post('/finish', directPasskeyRegisterFinishHandler);
    const finish = (challengeId: string) =>
      hono.request(
        `${API}/finish`,
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ challenge_id: challengeId, credential }),
        },
        env()
      );
    expect((await finish(started.challengeId)).status).toBeGreaterThanOrEqual(400);
    // Even mapped, the challenge it then consumes must be of its own type.
    const mapped = crypto.randomUUID();
    await store().storeChallengeRpc({
      id: `direct_passkey_register_map:${mapped}`,
      tenantId: TENANT,
      type: 'direct_passkey_register_map',
      userId: USER,
      challenge: mapped,
      ttl: 300,
    });
    await store().storeChallengeRpc({
      id: `direct_passkey_register:${USER}`,
      tenantId: TENANT,
      type: 'end_user_passkey_enrolment',
      userId: USER,
      challenge: 'Y2hhbGxlbmdl',
      ttl: 300,
      metadata: { session_id: 'session-1', origin: LOGIN, rpID: RP_ID },
    });
    const refused = await finish(mapped);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(passkeys()).toBe(0);
    expect(vi.mocked(verifyRegistrationResponse).mock.calls).toHaveLength(verifications);
    // The enrolment's own challenge is still there and completes.
    expect((await verify(token, started.challengeId)).status).toBe(201);
  });
});
