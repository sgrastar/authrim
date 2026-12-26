// External sign-in from its start to the account and the handoff, as the AWS entry of ar-bridge
// serves it: over SQLite stand-ins for the databases, the in-process account provisioner, and a relay
// that answers as the provider would.
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  AWS_EXTERNAL_IDP_OVERLAY_KEY,
  fetchAwsExternalIdp,
} from '@authrim/ar-bridge/aws-external-idp';
import type { Env } from '@authrim/ar-lib-core';
import { createAwsExternalIdpAccountProvisioner } from '@authrim/ar-management/aws-external-idp-account-provisioner';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import {
  AWS_ACCOUNT_CORE_STORE,
  AWS_ACCOUNT_PII_STORE,
  createAwsSingleStoreAccountResolver,
} from '../admin/admin-account-stores';
import { createAwsLookupHmacKeyProvider } from '../admin/admin-lookup-keys';
import { createAwsSingleStoreAccountAllocation } from '../control/local-account-allocation';
import { createAwsLiveLookupMembershipReader, createAwsRuntimeDataPorts } from '../data-runtime';
import { createAwsExternalIdpHttpPort } from '../egress/external-idp-http';
import type { EgressRelayRequest } from '../egress/relay-contract';
import { createAwsExternalIdpOverlay } from './external-idp';

const REPO_ROOT = resolve(__dirname, '../../../..');
const TENANT = 'default';
const ISSUER = 'https://id.example.test';
const RETURN_TO = `${ISSUER}/callback`;
const tokenKey = (encoding: 'hex' | 'base64url') =>
  createHash('sha256').update('synthetic token key').digest(encoding);
const KEY = { generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' };

function migrated(family: 'core' | 'pii' | 'lookup') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  // The D1 streams' triggers are not part of what is checked here; the PostgreSQL streams have none.
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  return db;
}

const IDP = 'https://idp.example.test';
const signing = await generateKeyPair('ES256');

/** An OpenID provider behind the relay: its keys are on a host only its discovery names. */
function provider(person: { sub: string; email: string }) {
  const asked: string[] = [];
  let nonce = '';
  const json = (body: unknown, status = 200) => ({
    status,
    headers: { 'content-type': 'application/json' },
    bodyBase64: btoa(JSON.stringify(body)),
  });
  const invoke = async (request: EgressRelayRequest) => {
    asked.push(request.url);
    switch (request.url) {
      case `${IDP}/.well-known/openid-configuration`:
        return json({
          issuer: IDP,
          authorization_endpoint: `${IDP}/authorize`,
          token_endpoint: `${IDP}/token`,
          jwks_uri: 'https://keys.example.test/jwks',
          response_types_supported: ['code'],
          subject_types_supported: ['public'],
          id_token_signing_alg_values_supported: ['ES256'],
        });
      case 'https://keys.example.test/jwks':
        return json({
          keys: [{ ...(await exportJWK(signing.publicKey)), kid: 'k1', alg: 'ES256' }],
        });
      case `${IDP}/token`:
        return json({
          access_token: 'upstream-access',
          token_type: 'Bearer',
          id_token: await new SignJWT({
            email: person.email,
            email_verified: true,
            name: 'Person',
            nonce,
          })
            .setProtectedHeader({ alg: 'ES256', kid: 'k1' })
            .setIssuer(IDP)
            .setAudience('upstream-client')
            .setSubject(person.sub)
            .setIssuedAt()
            .setExpirationTime('5m')
            .sign(signing.privateKey),
        });
      default:
        return json({}, 404);
    }
  };
  return { asked, invoke, setNonce: (value: string) => (nonce = value) };
}

function challengeStore() {
  const held = new Map<string, Record<string, unknown>>();
  return {
    held,
    rpc: {
      storeChallengeRpc: async (request: { id: string }) => {
        held.set(request.id, { ...request });
        return { success: true };
      },
      getChallengeRpc: async (id: string) => held.get(id) ?? null,
      consumeChallengeRpc: async (request: { id: string }) => {
        const found = held.get(request.id);
        held.delete(request.id);
        if (!found) throw new Error('Challenge not found or expired');
        return found;
      },
    },
  };
}

function environment(relay: ReturnType<typeof provider>) {
  const dbs = { core: migrated('core'), pii: migrated('pii'), lookup: migrated('lookup') };
  dbs.core
    .prepare(
      `INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
       VALUES (?, 'code-default', 'key-default', 'Default', 1, 1) ON CONFLICT (id) DO NOTHING`
    )
    .run(TENANT);
  const core = sqliteAdapter(dbs.core);
  const pii = sqliteAdapter(dbs.pii);
  const lookup = sqliteAdapter(dbs.lookup);
  const challenges = challengeStore();
  const sessions = new Map<string, Record<string, unknown>>();
  const ports = {
    rateLimit: {
      check: async () => ({ allowed: true, remaining: 9, resetAt: Date.now() / 1000 + 60 }),
    },
    challenges: { forIdentity: () => challenges.rpc },
    authorizationCodes: { store: async () => ({ success: true, expiresAt: Date.now() + 1_000 }) },
    sessions: {
      newSessionId: () => `g1:wnam:0:session_${randomUUID()}`,
      forSession: () => ({
        createSessionRpc: async (id: string, userId: string, ttl: number, data: unknown) => {
          const now = Date.now();
          const session = { id, userId, data, createdAt: now, expiresAt: now + ttl * 1_000 };
          sessions.set(id, session);
          return session;
        },
        getSessionRpc: async (id: string) => sessions.get(id) ?? null,
      }),
    },
    sessionRevocation: {
      forAccount: () => ({
        getAccountStateRpc: async () => ({ lifecycle: 'active' }),
        adoptCoreLifecycleRpc: async (...args: unknown[]) => ({
          state: { lifecycle: args[3], revokedAfterMs: null },
          endedSessions: [],
          changed: false,
        }),
      }),
    },
  };
  const env = {
    ISSUER_URL: ISSUER,
    UI_URL: ISSUER,
    DEFAULT_TENANT_ID: TENANT,
    AUTHRIM_ENVIRONMENT_NAME: 'aws-test',
    CONTROL: createAwsSingleStoreAccountAllocation({ tenantId: TENANT }),
    LOOKUP_HMAC_KEYS: createAwsLookupHmacKeyProvider({
      environmentId: 'aws-test',
      lookupReadKeys: [KEY],
    }),
    AUTH_RUNTIME_PORTS: ports,
    SETTINGS: { get: async () => null, put: async () => undefined },
    AUTHRIM_CONFIG: { get: async () => null },
    KEY_RUNTIME_PORTS: {
      getSecret: async () => ({ active: { value: tokenKey('base64url') } }),
    },
    ACCOUNT_STORES: createAwsSingleStoreAccountResolver({ core, pii, lookup }),
    RUNTIME_DATA_PORTS: createAwsRuntimeDataPorts([
      {
        tenantId: TENANT,
        allocationScope: 'tenant_exclusive',
        metadataCoreDb: core,
        accountCoreByBindingRef: { [AWS_ACCOUNT_CORE_STORE.bindingRef]: core },
        accountPiiByBindingRef: { [AWS_ACCOUNT_PII_STORE.bindingRef]: pii },
        lookupRows: [],
        coreAccountRouteGenerations: {},
        lookupReadKeys: [KEY],
        lookupMembershipReader: createAwsLiveLookupMembershipReader({ lookup, core }),
      },
    ]),
  } as unknown as Env;
  const overlay = createAwsExternalIdpOverlay({
    writerEnv: (tenantEnv) => tenantEnv,
    provisioner: createAwsExternalIdpAccountProvisioner({
      getEnv: () => env,
      directoryBudgetMs: 10_000,
    }),
    http: createAwsExternalIdpHttpPort({ invoke: relay.invoke }),
  });
  const tenantEnv = { ...env, [AWS_EXTERNAL_IDP_OVERLAY_KEY]: overlay } as unknown as Env;
  const work: Promise<unknown>[] = [];
  const send = async (path: string, headers: Record<string, string> = {}) => {
    const response = await fetchAwsExternalIdp(
      new Request(`${ISSUER}${path}`, {
        headers: { 'x-forwarded-for': '198.51.100.7', ...headers },
      }),
      tenantEnv,
      {
        waitUntil: (promise: Promise<unknown>) => work.push(promise),
        passThroughOnException: () => undefined,
      } as unknown as ExecutionContext
    );
    await Promise.allSettled(work.splice(0));
    return response;
  };
  return { dbs, relay, challenges, sessions, send };
}

async function sealed(value: string) {
  const { encrypt } = await import('../../../ar-bridge/src/utils/crypto');
  return encrypt(value, tokenKey('hex'));
}

async function addProvider(dbs: ReturnType<typeof environment>['dbs'], slug = 'example') {
  dbs.core
    .prepare(
      `INSERT INTO external_identity_providers (id, tenant_id, slug, name, protocol, provider_type,
         enabled, client_id, client_secret_encrypted, issuer, scopes, created_at, updated_at)
       VALUES (?, ?, ?, 'Example', 'oidc', 'oidc', 1, 'upstream-client', ?, ?,
         'openid email profile', 1, 1)`
    )
    .run(`provider-${slug}`, TENANT, slug, await sealed('upstream-secret'), IDP);
}

const cookieOf = (response: Response) =>
  response.headers
    .getSetCookie()
    .map((cookie) => cookie.split(';')[0])
    .join('; ');
const startOf = (slug: string) =>
  `/auth/external/${slug}/start?redirect_uri=${encodeURIComponent(RETURN_TO)}&client_id=login-ui&code_challenge=${'c'.repeat(43)}&code_challenge_method=S256`;

/** Starts the sign-in and answers as the provider's redirect back would. */
async function signIn(world: ReturnType<typeof environment>, slug = 'example') {
  const started = await world.send(startOf(slug));
  expect(started.status, await started.clone().text()).toBe(302);
  const authorize = new URL(started.headers.get('location') ?? '');
  expect(authorize.origin).toBe(IDP);
  expect(authorize.searchParams.get('redirect_uri')).toBe(
    `${ISSUER}/auth/external/${slug}/callback`
  );
  world.relay.setNonce(authorize.searchParams.get('nonce') ?? '');
  const state = authorize.searchParams.get('state') ?? '';
  const callback = `/auth/external/${slug}/callback?code=upstream-code&state=${encodeURIComponent(state)}`;
  return { state, callback, cookie: cookieOf(started) };
}

describe('external sign-in on AWS', () => {
  it('creates the account of a first sign-in, and signs the same person in again', async () => {
    const relay = provider({ sub: 'subject-42', email: 'person@example.com' });
    const world = environment(relay);
    await addProvider(world.dbs);
    for (const _round of ['first', 'again']) {
      const { callback, cookie } = await signIn(world);
      const answered = await world.send(callback, { cookie });
      expect(answered.status, await answered.clone().text()).toBe(302);
      const back = new URL(answered.headers.get('location') ?? '');
      expect(back.href.startsWith(RETURN_TO), back.href).toBe(true);
      expect(back.searchParams.get('error')).toBeNull();
    }
    expect(world.dbs.core.prepare('SELECT COUNT(*) AS n FROM identity_accounts').get()).toEqual({
      n: 1,
    });
    const links = world.dbs.pii
      .prepare(
        'SELECT provider_user_id, provisioning_state, access_token_encrypted FROM linked_identities'
      )
      .all() as { access_token_encrypted: string }[];
    expect(links).toEqual([
      expect.objectContaining({ provider_user_id: 'subject-42', provisioning_state: 'active' }),
    ]);
    expect(links[0].access_token_encrypted).not.toContain('upstream-access');
    expect(relay.asked).toContain('https://keys.example.test/jwks');
  });

  it('links another provider to the account that asked for it', async () => {
    const relay = provider({ sub: 'subject-42', email: 'person@example.com' });
    const world = environment(relay);
    await addProvider(world.dbs);
    await addProvider(world.dbs, 'second');
    const first = await signIn(world);
    const signedIn = await world.send(first.callback, { cookie: first.cookie });
    const [sessionId] = [...world.sessions.keys()];
    const { user_id: userId } = world.dbs.pii
      .prepare('SELECT user_id FROM linked_identities')
      .get() as { user_id: string };
    // What a link's start stores beside the state (its own checks are ar-bridge's tests).
    const second = await signIn(world, 'second');
    world.dbs.core
      .prepare('UPDATE external_idp_auth_states SET user_id = ?, session_id = ? WHERE state = ?')
      .run(userId, sessionId, second.state);
    const answered = await world.send(second.callback, {
      cookie: `${second.cookie}; ${cookieOf(signedIn)}`,
    });
    expect(answered.headers.get('location')).not.toContain('error');
    expect(
      world.dbs.pii
        .prepare(
          'SELECT user_id, provider_id, provisioning_state FROM linked_identities ORDER BY provider_id'
        )
        .all()
    ).toEqual([
      { user_id: userId, provider_id: 'provider-example', provisioning_state: 'active' },
      { user_id: userId, provider_id: 'provider-second', provisioning_state: 'active' },
    ]);
    expect(world.dbs.core.prepare('SELECT COUNT(*) AS n FROM identity_accounts').get()).toEqual({
      n: 1,
    });
  });

  it("refuses an answer whose state is another tenant's, without asking the provider", async () => {
    const relay = provider({ sub: 'subject-42', email: 'person@example.com' });
    const world = environment(relay);
    await addProvider(world.dbs);
    const { state, callback, cookie } = await signIn(world);
    world.dbs.core
      .prepare("UPDATE external_idp_auth_states SET tenant_id = 'acme' WHERE state = ?")
      .run(state);
    relay.asked.length = 0;
    const answered = await world.send(callback, { cookie });
    expect(answered.headers.get('location') ?? (await answered.text())).toContain('invalid_state');
    expect(relay.asked).toEqual([]);
    expect(
      world.dbs.core
        .prepare('SELECT consumed_at FROM external_idp_auth_states WHERE state = ?')
        .get(state)
    ).toEqual({ consumed_at: null });
    expect(world.dbs.core.prepare('SELECT COUNT(*) AS n FROM identity_accounts').get()).toEqual({
      n: 0,
    });
  });
});
