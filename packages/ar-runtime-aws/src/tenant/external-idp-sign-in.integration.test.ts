// External sign-in from its start to the account and the handoff, as the AWS entry of ar-bridge
// serves it: over SQLite stand-ins for the databases, the in-process account provisioner, and a relay
// that answers as the provider would.
import { createHash, randomUUID } from 'node:crypto';
import { resolve } from 'node:path';
import {
  AWS_EXTERNAL_IDP_OVERLAY_KEY,
  fetchAwsExternalIdp,
} from '@authrim/ar-bridge/aws-external-idp';
import { fetchAwsOidcEndUser, isAwsOidcEndUserRoute } from '@authrim/ar-auth/aws-oidc-end-user';
import { generateEmailDomainHash, type Env } from '@authrim/ar-lib-core';
import { createAwsExternalIdpAccountProvisioner } from '@authrim/ar-management/aws-external-idp-account-provisioner';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import {
  FAMILY_ID,
  freshTenantDatabases,
  type FreshTenantDatabases,
} from '../__tests__/fresh-tenant-fixture';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { sqliteTenantBootstrapContext } from '../__tests__/tenant-bootstrap-context';
import {
  AWS_ACCOUNT_CORE_STORE,
  AWS_ACCOUNT_PII_STORE,
  createAwsSingleStoreAccountResolver,
} from '../admin/admin-account-stores';
import { createAwsLookupHmacKeyProvider } from '../admin/admin-lookup-keys';
import { createAwsAdminSettingsStore } from '../admin/admin-settings-store';
import { createAwsSingleStoreAccountAllocation } from '../control/local-account-allocation';
import { createAwsLiveLookupMembershipReader, createAwsRuntimeDataPorts } from '../data-runtime';
import { createAwsExternalIdpHttpPort } from '../egress/external-idp-http';
import { emailDomainHashSecretOf } from '../keys/external-idp-token-key';
import type { EgressRelayRequest } from '../egress/relay-contract';
import { rebuildTenantRequest, resolveAwsBrowserContext } from '../ingress/browser-context';
import { buildAwsHostMap, dispatchAwsRequest, lookupAwsPublicHost } from '../ingress/host-map';
import { isServedLoginUiPath } from '../ingress/route-inventory';
import {
  PASSKEY_LOGIN_FLOW_ID,
  PASSKEY_LOGIN_FLOW_VERSION_ID,
  passkeyLoginFlowDefinition,
  writeTenantPasskeyLoginFlow,
} from '../maintenance/tenant-bootstrap-login-flow';
import { tenantBootstrap } from '../maintenance/tenant-bootstrap';
import { AWS_RUNTIME_STAGE } from '../stage';
import { createAwsExternalIdpListingFetcher, createAwsExternalIdpOverlay } from './external-idp';
import { writeTenantLoginClient } from './tenant-seed-writes';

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
  return withoutTriggers(db);
}

function withoutTriggers(db: ReturnType<typeof openSqlite>) {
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
        held.set(request.id, { ...request, expiresAt: Date.now() + 60_000 });
        return { success: true };
      },
      getChallengeRpc: async (id: string) => held.get(id) ?? null,
      consumeChallengeRpc: async (request: { id: string }) => {
        const found = held.get(request.id);
        held.delete(request.id);
        if (!found) throw new Error('Challenge not found or expired');
        return found;
      },
      claimChallengeRpc: async (request: { id: string }) => {
        if (held.has(request.id)) return { claimed: false };
        held.set(request.id, { ...request });
        return { claimed: true };
      },
      deleteChallengeRpc: async (id: string) => ({ deleted: held.delete(id) }),
    },
  };
}

function environment(
  relay: ReturnType<typeof provider>,
  loginUiOrigin = ISSUER,
  databases?: FreshTenantDatabases
) {
  const dbs = databases
    ? {
        core: withoutTriggers(databases.coreDb),
        pii: withoutTriggers(databases.piiDb),
        lookup: withoutTriggers(databases.lookupDb),
      }
    : { core: migrated('core'), pii: migrated('pii'), lookup: migrated('lookup') };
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
  const counted: string[] = [];
  const settings = databases ? createAwsAdminSettingsStore(databases.settingsReader) : null;
  const ports = {
    rateLimit: {
      check: async (...asked: unknown[]) => {
        counted.push(JSON.stringify(asked));
        return { allowed: true, remaining: 9, resetAt: Date.now() / 1000 + 60 };
      },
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
    UI_URL: loginUiOrigin,
    DEFAULT_TENANT_ID: TENANT,
    AUTHRIM_ENVIRONMENT_NAME: 'aws-test',
    CONTROL: createAwsSingleStoreAccountAllocation({ tenantId: TENANT }),
    LOOKUP_HMAC_KEYS: createAwsLookupHmacKeyProvider({
      environmentId: 'aws-test',
      lookupReadKeys: [KEY],
    }),
    AUTH_RUNTIME_PORTS: ports,
    SETTINGS: {
      get: async (key: string) => (await settings?.get(key)) ?? null,
      put: async () => undefined,
    },
    AUDIT_RUNTIME_PORTS: { append: async () => undefined },
    ENABLE_LOGIN_RUNTIME_FLOW: 'true',
    FLOW_RUNTIME_HMAC_SECRET: 'synthetic-flow-secret-with-at-least-32-bytes',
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
  tenantEnv.EXTERNAL_IDP = createAwsExternalIdpListingFetcher(() => tenantEnv, TENANT);
  const work: Promise<unknown>[] = [];
  const answer = async (request: Request) => {
    const serve = isAwsOidcEndUserRoute(request.method, new URL(request.url).pathname)
      ? fetchAwsOidcEndUser
      : fetchAwsExternalIdp;
    const response = await serve(request, tenantEnv, {
      waitUntil: (promise: Promise<unknown>) => work.push(promise),
      passThroughOnException: () => undefined,
    } as unknown as ExecutionContext);
    await Promise.allSettled(work.splice(0));
    return response;
  };
  const send = (path: string, headers: Record<string, string> = {}) =>
    answer(
      new Request(`${ISSUER}${path}`, {
        headers: { 'x-forwarded-for': '198.51.100.7', ...headers },
      })
    );
  return { dbs, relay, challenges, sessions, counted, send, answer, loginUiOrigin };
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
async function signIn(world: ReturnType<typeof environment>, slug = 'example', more = '') {
  const started = await world.send(startOf(slug) + more);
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

const INTERACTION = 'interaction-1';

/** A sign-in Flow signs in to an account and creates none: the person was here before. */
async function createAccount(world: ReturnType<typeof environment>) {
  const first = await signIn(world);
  await world.send(first.callback, { cookie: first.cookie });
  world.dbs.core.prepare('DELETE FROM external_idp_auth_states').run();
}

/**
 * The login UI's client, its approved origin and the tenant's sign-in Flow, as a new environment's
 * bootstrap writes them, and the interaction the sign-in page started.
 */
async function openLoginUi(world: ReturnType<typeof environment>) {
  await createAccount(world);
  const context = {
    tenantId: TENANT,
    coreOwner: sqliteAdapter(world.dbs.core),
    now: () => 1_000,
  } as never;
  await writeTenantLoginClient(context, world.loginUiOrigin);
  expect(await writeTenantPasskeyLoginFlow(context)).toBe(true);
  world.dbs.core
    .prepare(
      `INSERT INTO flow_interactions (id, tenant_id, flow_id, flow_version_id, state, contract_hash,
         signature, expires_at, created_at, updated_at, context_json)
       VALUES (?, ?, ?, ?, 'active', 'hash', 'signature', ?, 1, 1, '{"target_type":"tenant"}')`
    )
    .run(
      INTERACTION,
      TENANT,
      PASSKEY_LOGIN_FLOW_ID,
      PASSKEY_LOGIN_FLOW_VERSION_ID,
      Math.floor(Date.now() / 1000) + 600
    );
}

/**
 * A browser in front of the environment's public hosts: every request goes through the ingress's
 * host dispatch and request rebuild, and each host has its own cookies (no `Domain` is ever set).
 */
function browser(world: ReturnType<typeof environment>, adminUiOrigin: string) {
  const layout = { issuerOrigin: ISSUER, loginUiOrigin: world.loginUiOrigin, adminUiOrigin };
  const hosts = buildAwsHostMap(layout);
  const jars = new Map<string, Map<string, { value: string; path: string }>>();
  const go = async (
    address: string,
    init: {
      method?: string;
      body?: unknown;
      form?: Record<string, string>;
      origin?: string;
      referer?: string;
    } = {}
  ) => {
    const url = new URL(address);
    const host = lookupAwsPublicHost(hosts, url.host);
    if (!host) throw new Error(`no public host ${url.host}`);
    const method = init.method ?? 'GET';
    expect(dispatchAwsRequest(host, method, url.pathname, AWS_RUNTIME_STAGE)).toBe('tenant');
    const jar = jars.get(url.host) ?? new Map<string, { value: string; path: string }>();
    jars.set(url.host, jar);
    const cookie = [...jar]
      .filter(([, kept]) => url.pathname.startsWith(kept.path))
      .map(([name, kept]) => `${name}=${kept.value}`)
      .join('; ');
    const raw = new Request(url, {
      method,
      headers: {
        ...(cookie ? { cookie } : {}),
        ...(init.origin ? { origin: init.origin } : {}),
        ...(init.referer ? { referer: init.referer } : {}),
        ...(init.body ? { 'content-type': 'application/json' } : {}),
        ...(init.form ? { 'content-type': 'application/x-www-form-urlencoded' } : {}),
      },
      ...(init.body ? { body: JSON.stringify(init.body) } : {}),
      ...(init.form ? { body: new URLSearchParams(init.form).toString() } : {}),
    });
    const context = await resolveAwsBrowserContext({
      raw,
      host,
      layout,
      clientIp: '198.51.100.7',
      captured: { origin: raw.headers.get('origin'), referer: raw.headers.get('referer') },
      loginUiProxySecret: 'p'.repeat(43),
      nowMs: Date.now(),
    });
    const response = await world.answer(rebuildTenantRequest(raw, context, layout));
    for (const line of response.headers.getSetCookie()) {
      expect(line).not.toMatch(/;\s*domain=/iu);
      const [pair, ...attributes] = line.split(';').map((part) => part.trim());
      const at = pair.indexOf('=');
      const path = attributes.find((item) => /^path=/iu.test(item))?.slice(5) ?? '/';
      if (attributes.some((item) => /^max-age=0$/iu.test(item))) jar.delete(pair.slice(0, at));
      else jar.set(pair.slice(0, at), { value: pair.slice(at + 1), path });
    }
    return response;
  };
  const cookiesOf = (origin: string) => [...(jars.get(new URL(origin).host)?.keys() ?? [])];
  const giveCookie = (origin: string, name: string, value: string) => {
    const { host } = new URL(origin);
    const jar = jars.get(host) ?? new Map<string, { value: string; path: string }>();
    jars.set(host, jar.set(name, { value, path: '/' }));
  };
  return { go, cookiesOf, giveCookie };
}

/**
 * The provider's answer to `authorize`, followed to the host that handles it: on the issuer's
 * callback first, and from there once to the login UI's host when that is another one.
 */
async function answerAsProvider(
  world: ReturnType<typeof environment>,
  { go, cookiesOf }: ReturnType<typeof browser>,
  authorize: URL,
  mode: 'query' | 'form_post' = 'query'
) {
  expect(authorize.origin).toBe(IDP);
  world.relay.setNonce(authorize.searchParams.get('nonce') ?? '');
  const callback = new URL(authorize.searchParams.get('redirect_uri') ?? '');
  expect(callback.origin).toBe(ISSUER);
  const parameters = { code: 'upstream-code', state: authorize.searchParams.get('state') ?? '' };
  for (const [name, value] of Object.entries(parameters))
    if (mode === 'query') callback.searchParams.set(name, value);
  const asked = world.relay.asked.length;
  const first = await go(
    callback.href,
    mode === 'query'
      ? { referer: `${IDP}/` }
      : { method: 'POST', form: parameters, origin: IDP, referer: `${IDP}/` }
  );
  if (world.loginUiOrigin === ISSUER) return first;
  // The address holds the code (or its handle): it is neither kept nor told to the next page.
  expect(first.headers.get('referrer-policy')).toBe('no-referrer');
  expect(first.headers.get('cache-control')).toBe('no-store');
  expect(first.headers.get('content-security-policy')).toContain("default-src 'self'");
  const next = new URL(first.headers.get('location') ?? '');
  expect(next.origin + next.pathname).toBe(world.loginUiOrigin + callback.pathname);
  if (mode === 'query') expect(next.search).toBe(callback.search);
  else expect([...next.searchParams.keys()]).toEqual(['relay']);
  // Nothing was done on the way: the state still waits, and the provider was not asked.
  expect(world.relay.asked).toHaveLength(asked);
  expect(cookiesOf(ISSUER)).toEqual([]);
  expect(
    world.dbs.core
      .prepare('SELECT COUNT(*) AS n FROM external_idp_auth_states WHERE consumed_at IS NULL')
      .get()
  ).toEqual({ n: 1 });
  return go(next.href, { referer: `${IDP}/` });
}

interface FlowAnswer {
  interaction: { id: string; state: string; current_step_id: string | null };
  contract_hash: string;
  signature: string;
  contract: {
    ui: {
      steps: {
        id: string;
        source_node_id: string;
        component: string;
        render?: boolean;
        config?: { output_handles?: string[] };
      }[];
    };
  };
}

/**
 * What the login UI's pages do with a provider button: start (or resume) the page's Flow, submit
 * the provider to it as the chosen method, and only then go to the provider's start.
 */
function loginPage(
  world: ReturnType<typeof environment>,
  person: ReturnType<typeof browser>,
  kind: 'login' | 'registration'
) {
  const origin = world.loginUiOrigin;
  const page = { origin, referer: `${origin}/${kind === 'login' ? 'login' : 'signup'}` };
  let flow: FlowAnswer;
  const post = (path: string, body: unknown) =>
    person.go(`${origin}${path}`, { method: 'POST', body, ...page });
  const step = () =>
    flow.contract.ui.steps.find((item) => item.id === flow.interaction.current_step_id);
  const submit = async (handle: string | undefined) => {
    const response = await post(`/api/v1/login/interactions/${flow.interaction.id}/submit`, {
      step_id: step()?.id,
      node_id: step()?.source_node_id,
      selected_handle: handle,
      contract_hash: flow.contract_hash,
      signature: flow.signature,
    });
    if (response.ok) {
      const { interaction } = await response.clone().json<FlowAnswer>();
      flow = { ...flow, interaction };
    }
    return response;
  };
  const start = async (body: object = { flow_kind: kind }) => {
    const response = await post('/api/v1/login/interactions/start', body);
    expect(response.status, await response.clone().text()).toBe(200);
    flow = await response.json<FlowAnswer>();
  };
  return {
    start,
    submit,
    step,
    interaction: () => flow.interaction,
    resume: () =>
      start({
        resume_interaction_id: flow.interaction.id,
        contract_hash: flow.contract_hash,
        signature: flow.signature,
      }),
    toProvider: async (slug = 'example') => {
      const query = new URLSearchParams({
        redirect_uri: `${origin}/callback`,
        client_id: 'login-ui',
        code_challenge: 'c'.repeat(43),
        code_challenge_method: 'S256',
        runtime_interaction_id: flow.interaction.id,
        ...(kind === 'registration' ? { purpose: 'signup' } : {}),
      });
      return person.go(`${origin}/api/external/${slug}/start?${query.toString()}`, {
        referer: page.referer,
      });
    },
    finalize: (back: URL) =>
      post('/auth/external/handoff/finalize', {
        handoff_token: back.searchParams.get('handoff_token'),
        state: back.searchParams.get('state'),
        client_id: 'login-ui',
      }),
  };
}

const accounts = (world: ReturnType<typeof environment>) =>
  world.dbs.core.prepare('SELECT COUNT(*) AS n FROM identity_accounts').get();

/**
 * Publishes the sign-in Flow again, under a version of its own (the runtime keeps a version's
 * contract for a while): as it is, or as environments made before had it, with one branch, for a
 * passkey.
 */
function publishSignInFlow(world: ReturnType<typeof environment>, shape: 'current' | 'old') {
  const { runtime, editor } = passkeyLoginFlowDefinition();
  const flow = { runtime: structuredClone(runtime), editor: structuredClone(editor) };
  if (shape === 'old') {
    const [, node, end] = flow.editor.nodes;
    node.config = { ...node.config, output_handles: ['passkey'] };
    flow.runtime.ui.steps[1].config = node.config;
    flow.editor.edges.push({
      id: 'authentication:passkey',
      source: node.id,
      source_handle: 'passkey',
      target: end.id,
    });
  }
  const version = `flow-version-again-${randomUUID()}`;
  world.dbs.core
    .prepare(
      `INSERT INTO flow_versions (id, tenant_id, flow_id, version_number, schema_version,
         runtime_snapshot_json, editor_snapshot_json, validation_result_json, published_at, created_at)
       SELECT ?, tenant_id, flow_id,
         (SELECT MAX(version_number) + 1 FROM flow_versions WHERE flow_id = source.flow_id), schema_version, ?, ?, validation_result_json, 1, 1
         FROM flow_versions AS source WHERE id = ?`
    )
    .run(
      version,
      JSON.stringify(flow.runtime),
      JSON.stringify(flow.editor),
      PASSKEY_LOGIN_FLOW_VERSION_ID
    );
  world.dbs.core
    .prepare('UPDATE flows SET published_version_id = ? WHERE id = ?')
    .run(version, PASSKEY_LOGIN_FLOW_ID);
}

/** Saves what each provider is used for, as an administrator does. */
const useProviders = (databases: FreshTenantDatabases, usage: object[]) =>
  databases.saveSettings('authentication-methods', {
    'authentication-methods.external_provider_usage': JSON.stringify(usage),
  });
const IN_USE = [{ id: 'example', loginEnabled: true, signupEnabled: true }];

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

  it('gives a first sign-in the role of a rule for its e-mail domain, as the rules stand then', async () => {
    const domainHash = await generateEmailDomainHash(
      'anyone@example.com',
      emailDomainHashSecretOf(tokenKey('hex'))
    );
    const person = { sub: 'subject-42', email: 'person@example.com' };
    const relay = provider(person);
    const world = environment(relay);
    await addProvider(world.dbs);
    const signInAs = async (sub: string, email: string) => {
      Object.assign(person, { sub, email });
      const { callback, cookie } = await signIn(world);
      const answered = await world.send(callback, { cookie });
      expect(answered.headers.get('location')).not.toContain('error');
      const { user_id: userId } = world.dbs.pii
        .prepare('SELECT user_id FROM linked_identities WHERE provider_user_id = ?')
        .get(sub) as { user_id: string };
      return world.dbs.core
        .prepare("SELECT role_id FROM role_assignments WHERE subject_id = ? AND role_id = 'staff'")
        .all(userId);
    };
    world.dbs.core
      .prepare(
        `INSERT INTO roles (id, tenant_id, name, permissions_json, grant_tier, created_at, updated_at)
         VALUES ('staff', ?, 'staff', '["report:read"]', 1, 1, 1)`
      )
      .run(TENANT);
    expect(await signInAs('before', 'before@example.com')).toEqual([]);
    world.dbs.core
      .prepare(
        `INSERT INTO role_assignment_rules (id, tenant_id, name, role_id, conditions_json,
           actions_json, created_at, updated_at)
         VALUES ('rar_1', ?, 'Staff', 'staff', ?, '[{"type":"assign_role"}]', 1, 1)`
      )
      .run(
        TENANT,
        JSON.stringify({ field: 'email_domain_hash', operator: 'eq', value: domainHash })
      );
    // Read at each sign-in: the one just before kept no copy of the rules.
    expect(await signInAs('with', 'with@example.com')).toEqual([{ role_id: 'staff' }]);
    expect(await signInAs('elsewhere', 'person@elsewhere.example')).toEqual([]);
    world.dbs.core
      .prepare("UPDATE role_assignment_rules SET is_active = 0 WHERE id = 'rar_1'")
      .run();
    expect(await signInAs('after', 'after@example.com')).toEqual([]);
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

  const LOGIN = 'https://login.example.test';
  const CONSOLE = 'https://admin.example.test';
  const LAYOUTS = [
    ['one host for all', ISSUER, ISSUER],
    ['the login UI on a host of its own', LOGIN, ISSUER],
    ['the login UI and the console on one host', LOGIN, LOGIN],
    ['three hosts', LOGIN, CONSOLE],
  ] as const;
  it.each(
    LAYOUTS.flatMap(([name, login, admin]) =>
      (['query', 'form_post'] as const).map((mode) => [name, mode, login, admin] as const)
    )
  )('signs a browser in with %s (%s)', async (_name, mode, loginUiOrigin, adminUiOrigin) => {
    const relay = provider({ sub: 'subject-42', email: 'person@example.com' });
    const world = environment(relay, loginUiOrigin);
    await addProvider(world.dbs);
    await openLoginUi(world);
    const person = browser(world, adminUiOrigin);
    const { go, cookiesOf } = person;
    const page = `${loginUiOrigin}/login`;

    // The login UI's own address of the start: relative to its page.
    const startUrl = new URL('/api/external/example/start', loginUiOrigin);
    for (const [name, value] of Object.entries({
      redirect_uri: `${loginUiOrigin}/callback`,
      client_id: 'login-ui',
      code_challenge: 'c'.repeat(43),
      code_challenge_method: 'S256',
      runtime_interaction_id: INTERACTION,
    }))
      startUrl.searchParams.set(name, value);
    world.counted.length = 0;
    const started = await go(startUrl.href, { referer: page });
    expect(cookiesOf(loginUiOrigin)).toHaveLength(1);
    const authorize = new URL(started.headers.get('location') ?? '');
    const answered = await answerAsProvider(world, person, authorize, mode);
    // The start and the answer, each once: passing the answer on is counted apart.
    const spent = world.counted.filter((asked) => /bridge_external(?!_)/u.test(asked));
    expect(spent, world.counted.join('\n')).toHaveLength(2);
    expect(world.counted.filter((asked) => asked.includes('bridge_external_pass_on'))).toHaveLength(
      loginUiOrigin === ISSUER ? 0 : 1
    );
    const back = new URL(answered.headers.get('location') ?? '');
    expect(back.origin + back.pathname, back.href).toBe(`${loginUiOrigin}/callback`);
    expect(isServedLoginUiPath(back.pathname, AWS_RUNTIME_STAGE)).toBe(true);
    expect(cookiesOf(loginUiOrigin)).toContain('authrim_session');

    const finalize = (origin: string) =>
      go(`${loginUiOrigin}/auth/external/handoff/finalize`, {
        method: 'POST',
        origin,
        body: {
          handoff_token: back.searchParams.get('handoff_token'),
          state: back.searchParams.get('state'),
          client_id: 'login-ui',
        },
      });
    for (const other of [
      'https://evil.example.test',
      `${loginUiOrigin}:8443`,
      loginUiOrigin.replace('https:', 'http:'),
      ...(loginUiOrigin === ISSUER ? [] : [ISSUER]),
    ]) {
      const refused = await finalize(other);
      expect(refused.status, other).toBe(403);
    }
    // A refused origin spends nothing: the login UI still redeems the same handoff.
    const finalized = await finalize(loginUiOrigin);
    expect(finalized.status, await finalized.clone().text()).toBe(200);
    expect(cookiesOf(loginUiOrigin)).toContain('authrim_session');
  });

  it.each(
    LAYOUTS.flatMap(([name, login, admin]) =>
      (['query', 'form_post'] as const).map((mode) => [name, mode, login, admin] as const)
    )
  )(
    'links a provider for a person signed in on the login UI host only, with %s (%s)',
    async (_name, mode, loginUiOrigin, adminUiOrigin) => {
      const relay = provider({ sub: 'subject-42', email: 'person@example.com' });
      const world = environment(relay, loginUiOrigin);
      await addProvider(world.dbs);
      await addProvider(world.dbs, 'second');
      await openLoginUi(world);
      const person = browser(world, adminUiOrigin);
      // As a passkey sign-in leaves it: the session's cookie is the login UI host's.
      const [sessionId] = [...world.sessions.keys()];
      person.giveCookie(loginUiOrigin, 'authrim_session', sessionId);

      const page = { origin: loginUiOrigin, referer: `${loginUiOrigin}/account` };
      const asked = await person.go(`${loginUiOrigin}/auth/external/links`, {
        method: 'POST',
        body: { provider_id: 'second' },
        ...page,
      });
      expect(asked.status, await asked.clone().text()).toBe(200);
      const { authorization_url: startUrl } = await asked.json<{ authorization_url: string }>();
      expect(new URL(startUrl).origin).toBe(loginUiOrigin);
      const started = await person.go(startUrl, { referer: page.referer });
      const authorize = new URL(started.headers.get('location') ?? '');
      const answered = await answerAsProvider(world, person, authorize, mode);
      expect(answered.headers.get('location')).toBe(`${loginUiOrigin}/account?social_link=linked`);
      expect(
        world.dbs.pii
          .prepare('SELECT COUNT(DISTINCT user_id) AS n, COUNT(*) AS links FROM linked_identities')
          .get()
      ).toEqual({ n: 1, links: 2 });
    }
  );

  it.each(['query', 'form_post'] as const)(
    'refuses on the issuer an answer for a login UI origin withdrawn since the start (%s)',
    async (mode) => {
      const relay = provider({ sub: 'subject-42', email: 'person@example.com' });
      const world = environment(relay, LOGIN);
      await addProvider(world.dbs);
      await openLoginUi(world);
      const { go } = browser(world, CONSOLE);
      const query = new URLSearchParams({
        redirect_uri: `${LOGIN}/callback`,
        client_id: 'login-ui',
        code_challenge: 'c'.repeat(43),
        code_challenge_method: 'S256',
        runtime_interaction_id: INTERACTION,
      });
      const started = await go(`${LOGIN}/api/external/example/start?${query.toString()}`, {
        referer: `${LOGIN}/login`,
      });
      const authorize = new URL(started.headers.get('location') ?? '');
      const callback = new URL(authorize.searchParams.get('redirect_uri') ?? '');
      const answer = { code: 'code-kept', state: authorize.searchParams.get('state') ?? '' };
      world.dbs.core.prepare('UPDATE web_origin_registry SET is_active = 0').run();
      relay.asked.length = 0;

      if (mode === 'query') callback.search = new URLSearchParams(answer).toString();
      const refused = await go(
        callback.href,
        mode === 'query' ? {} : { method: 'POST', form: answer, origin: IDP }
      );
      const location = refused.headers.get('location') ?? '';
      expect(location).toContain('invalid_state');
      expect(location).not.toMatch(/code-kept|relay=|\/auth\/external\//u);
      expect(relay.asked).toEqual([]);
    }
  );

  it("keeps the fragment relay page's own policy, so that its script runs", async () => {
    const world = environment(provider({ sub: 'subject-42', email: 'person@example.com' }));
    await addProvider(world.dbs);
    const page = await world.send('/auth/external/example/callback');
    expect(page.status).toBe(200);
    const nonce = /<script nonce="([^"]+)"/u.exec(await page.text())?.[1];
    expect(nonce).toBeTruthy();
    expect(page.headers.get('content-security-policy')).toContain(`'nonce-${nonce}'`);
    expect(page.headers.get('content-security-policy')).not.toContain("script-src 'self'");
    expect(page.headers.get('x-frame-options')).toBe('DENY');
  });

  it('refuses the handoff once the login UI origin is withdrawn from the registry', async () => {
    const relay = provider({ sub: 'subject-42', email: 'person@example.com' });
    const world = environment(relay);
    await addProvider(world.dbs);
    await openLoginUi(world);
    const { callback, cookie } = await signIn(
      world,
      'example',
      `&runtime_interaction_id=${INTERACTION}`
    );
    const answered = await world.send(callback, { cookie });
    const back = new URL(answered.headers.get('location') ?? '');
    const finalize = () =>
      browser(world, ISSUER).go(`${ISSUER}/auth/external/handoff/finalize`, {
        method: 'POST',
        origin: ISSUER,
        body: {
          handoff_token: back.searchParams.get('handoff_token'),
          state: back.searchParams.get('state'),
          client_id: 'login-ui',
        },
      });
    world.dbs.core.prepare('UPDATE web_origin_registry SET handoff_allowed = 0').run();
    expect((await finalize()).status).toBe(403);
    world.dbs.core
      .prepare('UPDATE web_origin_registry SET handoff_allowed = 1, is_active = 0')
      .run();
    expect((await finalize()).status).toBe(403);
    world.dbs.core.prepare('UPDATE web_origin_registry SET is_active = 1').run();
    expect((await finalize()).status).toBe(200);
  });

  describe.each([
    ['one host for all', ISSUER, ISSUER],
    ['the login UI on a host of its own', LOGIN, CONSOLE],
  ])("from the login UI's own pages, with %s", (_name, loginUiOrigin, adminUiOrigin) => {
    async function opened(kind: 'login' | 'registration', accountExists: boolean) {
      const relay = provider({ sub: 'subject-42', email: 'person@example.com' });
      const databases = await freshTenantDatabases();
      const world = environment(relay, loginUiOrigin, databases);
      await addProvider(world.dbs);
      if (accountExists) await createAccount(world);
      // The tenant as the maintenance job prepares it, then the provider put to use on it.
      const prepared = await tenantBootstrap(
        sqliteTenantBootstrapContext(databases, () => Date.now()),
        {
          action: 'tenant-bootstrap',
          tenantId: TENANT,
          layout: { issuerOrigin: ISSUER, loginUiOrigin },
          tokenFamilyId: FAMILY_ID,
        }
      );
      expect(prepared.phase).toBe('prepared');
      await useProviders(databases, IN_USE);
      const person = browser(world, adminUiOrigin);
      return { world, databases, person, page: loginPage(world, person, kind) };
    }

    it.each([
      ['signs in a person whose account is linked', 'login', true],
      ['signs up a person seen for the first time', 'registration', false],
      ['signs in, from the sign-up page, a person who has an account', 'registration', true],
    ] as const)('%s', async (_case, kind, accountExists) => {
      const { world, person, page } = await opened(kind, accountExists);
      expect(accounts(world)).toEqual({ n: accountExists ? 1 : 0 });
      await page.start();
      if (page.step()?.render === false) expect((await page.submit('next')).status).toBe(200);
      expect(page.step()?.config?.output_handles).toContain('example');

      const chosen = await page.submit('example');
      expect(chosen.status, await chosen.clone().text()).toBe(200);
      expect(page.interaction().state).toBe('active');
      const started = await page.toProvider();
      expect(started.status, await started.clone().text()).toBe(302);
      const answered = await answerAsProvider(
        world,
        person,
        new URL(started.headers.get('location') ?? '')
      );
      const back = new URL(answered.headers.get('location') ?? '');
      expect(back.origin + back.pathname, back.href).toBe(`${loginUiOrigin}/callback`);
      expect(back.searchParams.get('error'), back.href).toBeNull();
      const finalized = await page.finalize(back);
      expect(finalized.status, await finalized.clone().text()).toBe(200);

      // Back on the page: the Flow goes on from where it waited, and ends with the session.
      await page.resume();
      for (let left = 5; left > 0 && page.interaction().state !== 'completed'; left -= 1) {
        const next = await page.submit('completed');
        expect(next.status, await next.clone().text()).toBe(200);
      }
      expect(page.interaction().state).toBe('completed');
      expect(accounts(world)).toEqual({ n: 1 });
      const { user_id: userId } = world.dbs.pii
        .prepare('SELECT user_id FROM linked_identities')
        .get() as { user_id: string };
      expect(
        world.dbs.core
          .prepare('SELECT user_id FROM flow_interactions WHERE id = ?')
          .get(page.interaction().id)
      ).toEqual({ user_id: userId });
      expect(person.cookiesOf(loginUiOrigin)).toContain('authrim_session');
    });

    it('offers the methods the published sign-in Flow can go on with, and takes each', async () => {
      const { world, databases, page } = await opened('login', true);
      await databases.saveSettings('authentication-methods', {
        'authentication-methods.email_otp.login_enabled': true,
      });
      const chosen = async (handle: string) => {
        await page.start();
        if (page.step()?.render === false) await page.submit('next');
        const offered = page.step()?.config?.output_handles;
        return { offered, status: (await page.submit(handle)).status };
      };
      publishSignInFlow(world, 'current');
      // Without branches of its own the step takes whatever the settings turn on.
      const all = ['mail_otp', 'passkey', 'example'];
      for (const handle of all)
        expect(await chosen(handle), handle).toEqual({ offered: all, status: 200 });

      publishSignInFlow(world, 'old');
      expect(await chosen('passkey')).toEqual({ offered: ['passkey'], status: 200 });
      for (const handle of ['mail_otp', 'example'])
        expect(await chosen(handle), handle).toEqual({ offered: ['passkey'], status: 400 });
    });

    it.each(['login', 'registration'] as const)(
      'refuses at the Flow a provider the tenant does not use (%s)',
      async (kind) => {
        const { world, databases, page } = await opened(kind, true);
        const other = kind === 'login' ? 'signupEnabled' : 'loginEnabled';
        const wanted = kind === 'login' ? 'loginEnabled' : 'signupEnabled';
        const refusals: [string, () => Promise<unknown>][] = [
          ['an empty list', () => useProviders(databases, [])],
          [
            'off for this use',
            () => useProviders(databases, [{ id: 'example', [wanted]: false, [other]: true }]),
          ],
        ];
        for (const [name, turnOff] of refusals) {
          await turnOff();
          await page.start();
          if (page.step()?.render === false) await page.submit('next');
          // The page may still draw the button for a moment (the contract is cached): the submit
          // is what refuses.
          const chosen = await page.submit('example');
          expect(chosen.status, name).toBe(400);
          expect(await chosen.text(), name).toContain('authentication_method_unavailable');
        }
        // Still on the tenant's list but turned off itself: its start refuses, and nobody is sent out.
        await useProviders(databases, IN_USE);
        world.dbs.core.prepare('UPDATE external_identity_providers SET enabled = 0').run();
        await page.start();
        if (page.step()?.render === false) await page.submit('next');
        await page.submit('example');
        const asked = world.relay.asked.length;
        const started = await page.toProvider();
        expect(started.headers.get('location') ?? '').not.toContain(IDP);
        expect(started.status).toBe(404);
        expect(world.relay.asked).toHaveLength(asked);
      }
    );
  });
});
