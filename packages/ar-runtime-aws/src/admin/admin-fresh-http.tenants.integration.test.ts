import { resolve } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import type { AuthRuntimePorts } from '@authrim/ar-lib-core/types/auth-runtime-ports';
import { readTenantRuntimeBootstrapPhase } from '@authrim/ar-lib-core/services/tenant-runtime-bootstrap';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { memoryKms } from '../__tests__/fresh-tenant-fixture';
import { createSoftwarePasskey } from '../__tests__/software-passkey';
import { openSqlite, sqliteAdapter } from '../__tests__/sqlite-adapter';
import { createAwsSamlRuntime } from '../http-runtime';
import { createPostgresAuditRuntimePorts } from '../storage/postgres-audit';
import { runAwsAdminTaskTick } from '@authrim/ar-management/aws-admin-api';
import type { AwsAdminApiConfig } from './admin-api-config';
import { generateAwsAdminAuditLogStore } from './admin-audit-store';
import { createAwsFreshAdminRuntime } from './admin-fresh-env';

const REPO_ROOT = resolve(__dirname, '../../../..');
const ADMIN = 'https://admin.example.test';
const ISSUER = 'https://id.example.test';
const LOGIN = 'https://login.id.example.test';
const EDGE_IP = '130.176.0.1';
const VIEWER_IP = '198.51.100.10';
const VERIFY = 'V'.repeat(43);
const TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';
const FIRST = 'first-admin';
const ENVIRONMENT = 'env-tenants-test';
const TOKEN_FAMILY_ID = 'TokenFamilyIdFixture00';
const KEYRING = JSON.stringify({ current: 1, keys: { 1: 't'.repeat(32) } });

function migrated(family: 'admin' | 'core' | 'pii' | 'control' | 'lookup') {
  const db = openSqlite();
  for (const sql of readCurrentStreamSql(resolve(REPO_ROOT, `migrations/${family}/d1/`)))
    db.exec(sql);
  for (const { name } of db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'trigger'")
    .all() as { name: string }[])
    db.exec(`DROP TRIGGER "${name}"`);
  return db;
}

const adminDb = migrated('admin');
const coreDb = migrated('core');
const piiDb = migrated('pii');
const controlDb = migrated('control');
const lookupDb = migrated('lookup');
coreDb.exec('PRAGMA foreign_keys = ON');

function withoutRowLocks(adapter: DatabaseAdapter): DatabaseAdapter {
  const strip = (sql: string) => sql.replace(/\s+FOR UPDATE\s*$/u, '');
  return new Proxy(adapter, {
    get(target, key, receiver) {
      if (key === 'query' || key === 'queryOne' || key === 'execute')
        return (sql: string, ...rest: unknown[]) =>
          (target[key] as (...args: unknown[]) => unknown)(strip(sql), ...rest);
      if (key === 'batch')
        return (statements: Array<{ sql: string }>) =>
          target.batch(statements.map((item) => ({ ...item, sql: strip(item.sql) })));
      return Reflect.get(target, key, receiver) as unknown;
    },
  });
}

const adminAdapter = sqliteAdapter(adminDb);
const coreReaderAdapter = sqliteAdapter(coreDb);
const coreWriterAdapter = withoutRowLocks(sqliteAdapter(coreDb));
const piiReaderAdapter = sqliteAdapter(piiDb);
const piiWriterAdapter = sqliteAdapter(piiDb);
const controlAdapter = sqliteAdapter(controlDb);
const lookupWriterAdapter = sqliteAdapter(lookupDb);

const adapters: Record<string, DatabaseAdapter> = {
  'postgresql://runtime@db/admin': adminAdapter,
  'postgresql://reader@db/core': coreReaderAdapter,
  'postgresql://writer@db/core': coreWriterAdapter,
  'postgresql://reader@db/pii': piiReaderAdapter,
  'postgresql://writer@db/pii': piiWriterAdapter,
  'postgresql://runtime@db/control': controlAdapter,
  'postgresql://writer@db/lookup': lookupWriterAdapter,
};

const createDatabase = vi.fn((url: string) => {
  const adapter = adapters[url];
  if (!adapter) throw new Error(`unexpected database ${url}`);
  return adapter;
});

const keys = new Map<string, string>();
const state = {
  putKey: vi.fn(async (input: { key: string; value: string }) => {
    keys.set(input.key, input.value);
  }),
  getKey: vi.fn(async (input: { key: string }) => keys.get(input.key) ?? null),
  deleteKey: vi.fn(async (input: { key: string }) => keys.delete(input.key)),
};
const allow = vi.fn(async () => ({
  allowed: true,
  remaining: 99,
  resetAt: Date.now() / 1000 + 60,
}));
const auditedTenants: Array<{ tenantId: string; action: string }> = [];
const audit = createPostgresAuditRuntimePorts(
  {
    query: vi.fn(async (_sql: string, values: unknown[]) => {
      auditedTenants.push({ tenantId: String(values[0]), action: String(values[3]) });
      return { rows: [{ id: values[1] }], rowCount: 1 } as never;
    }),
  },
  '*'
);
const store = generateAwsAdminAuditLogStore();
const kms = memoryKms();

function runtime(config: Pick<AwsAdminApiConfig, 'profile' | 'mode'>) {
  const multiTenant = config.profile === 'm6_tenants';
  const admin = createAwsFreshAdminRuntime({
    config: { ...config, origin: ADMIN },
    environmentName: ENVIRONMENT,
    state,
    rateLimit: { check: allow },
    auth: { rateLimit: { check: allow } } as unknown as AuthRuntimePorts,
    audit,
    lookupReadKeys: [{ generation: 1, secret: 'synthetic-lookup-key-with-at-least-32-bytes' }],
    adminDatabaseUrl: 'postgresql://runtime@db/admin',
    adminCoreDatabaseUrl: 'postgresql://reader@db/core',
    adminPiiDatabaseUrl: 'postgresql://reader@db/pii',
    ...(config.profile !== 'm0_setup'
      ? {
          adminCoreWriterDatabaseUrl: 'postgresql://writer@db/core',
          adminLookupWriterDatabaseUrl: 'postgresql://writer@db/lookup',
          adminPiiWriterDatabaseUrl: 'postgresql://writer@db/pii',
          controlDatabaseUrl: 'postgresql://runtime@db/control',
          adminAuditLogStore: store,
          tombstoneHmacKeyring: KEYRING,
          issuerOrigin: ISSUER,
          loginUiOrigin: LOGIN,
        }
      : {}),
    ...(multiTenant
      ? {
          tenantProvisioning: {
            tokenFamilyId: TOKEN_FAMILY_ID,
            dataKeys: kms.port,
          },
        }
      : {}),
    loggingCursorHmacSecret: 'C'.repeat(43),
    assertStateReady: async () => undefined,
    createDatabase,
    assertAdminGrantsReady: async () => undefined,
    assertCoreWriterGrantsReady: async () => undefined,
    assertLookupWriterGrantsReady: async () => undefined,
    assertPiiWriterGrantsReady: async () => undefined,
  });
  const { app } = createAwsSamlRuntime({
    tenants: [],
    platformAdmin: {
      tenantId: 'default',
      multiTenant,
      admin,
      ingress: { originVerifySecret: VERIFY },
    },
  });
  return { admin, app };
}

type Served = ReturnType<typeof runtime>['app'];
let requestSeq = 0;

async function send(
  app: Served,
  path: string,
  init: {
    method?: string;
    body?: unknown;
    cookie?: string;
    tenantId?: string;
    idempotencyKey?: string;
  } = {}
) {
  const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-authrim-origin-verify': VERIFY,
    'cloudfront-viewer-address': `${VIEWER_IP}:46532`,
    'x-tenant-id': init.tenantId ?? 'default',
  };
  if (method !== 'GET') headers.origin = ADMIN;
  if (init.body !== undefined) headers['content-type'] = 'application/json';
  if (init.cookie) headers.cookie = init.cookie;
  if (method === 'POST' && (path === '/api/admin/tenants' || path === '/api/admin/clients')) {
    headers['idempotency-key'] = init.idempotencyKey ?? `idem-${++requestSeq}-${Date.now()}`;
  }
  const response = await app.fetch(
    new Request(`${ADMIN}${path}`, {
      method,
      headers,
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    { requestContext: { http: { sourceIp: EDGE_IP } } }
  );
  const text = await response.text();
  let body: Record<string, unknown> = {};
  try {
    body = text ? (JSON.parse(text) as Record<string, unknown>) : {};
  } catch {
    body = { text };
  }
  return { status: response.status, body, cookie: response.headers.get('set-cookie') };
}

async function enrolAndSignIn(targetApp: Served): Promise<string> {
  const now = Date.now();
  adminDb
    .prepare(
      `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
       VALUES (?, 'default', 'first@example.test', 'First', 1, 'active', ?, ?)`
    )
    .run(FIRST, now, now);
  adminDb
    .prepare(
      `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
       VALUES ('assignment-first', 'default', ?, 'role_ar_super_admin', 'global', NULL, ?)`
    )
    .run(FIRST, now);
  adminDb
    .prepare(
      `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
       VALUES (?, 'default', ?, 'pending', ?, ?, 'initial_setup')`
    )
    .run(TOKEN, FIRST, now + 600_000, now);
  const setup = runtime({ profile: 'm0_setup', mode: 'read_only' });
  const passkey = await createSoftwarePasskey(ADMIN);
  const options = await send(setup.app, '/api/admin/setup-token/passkey/options', {
    body: { token: TOKEN, rp_id: 'admin.example.test' },
  });
  const registration = options.body.options as { challenge: string; user: { id: string } };
  const completed = await send(setup.app, '/api/admin/setup-token/passkey/complete', {
    body: {
      token: TOKEN,
      challenge_id: options.body.challenge_id,
      passkey_response: await passkey.register(registration.challenge),
      origin: ADMIN,
    },
  });
  expect(completed.status).toBe(200);
  await setup.admin.close();

  const signInOptions = await send(targetApp, '/api/admin/auth/passkey/options', { body: {} });
  const challenge = (signInOptions.body.options as { challenge: string }).challenge;
  const verified = await send(targetApp, '/api/admin/auth/passkey/verify', {
    body: {
      challengeId: signInOptions.body.challengeId,
      credential: await passkey.assert(challenge, registration.user.id),
    },
  });
  expect(verified.status).toBe(200);
  const cookie = /authrim_admin_session=[^;]+/u.exec(verified.cookie ?? '')?.[0];
  if (!cookie) throw new Error('admin_session_cookie_missing');
  return cookie;
}

describe('fresh environment m6_tenants end-to-end tenant creation, switching, and cross-instance retry', () => {
  const instanceA = runtime({ profile: 'm6_tenants', mode: 'read_write' });
  let cookie: string;

  afterAll(async () => {
    await instanceA.admin.close();
  });

  it('provisions a new tenant end-to-end to active over postgres registry rows and enables its runtime bootstrap', async () => {
    cookie = await enrolAndSignIn(instanceA.app);

    const presets = await send(instanceA.app, '/api/admin/tenant-flow-presets', { cookie });
    expect(presets.status).toBe(200);

    const listed = await send(instanceA.app, '/api/admin/tenants', { cookie });
    expect(listed.status).toBe(200);
    expect(listed.body.supported_isolation_policies).toEqual(['shared_pool']);

    const exclusiveRejected = await send(instanceA.app, '/api/admin/tenants', {
      cookie,
      body: {
        id: 'exclusive-attempt',
        name: 'Exclusive Attempt',
        isolation_policy: 'tenant_exclusive',
      },
    });
    expect(exclusiveRejected.status).toBe(400);

    const hostCollisionRejected = await send(instanceA.app, '/api/admin/tenants', {
      cookie,
      body: {
        id: 'login',
        name: 'Colliding Login Host',
      },
    });
    expect(hostCollisionRejected.status).toBe(400);

    const created = await send(instanceA.app, '/api/admin/tenants', {
      cookie,
      body: {
        id: 'acme',
        name: 'Acme Tenant',
        description: 'Acme workspace',
      },
    });
    expect(created.status).toBe(202);
    expect(created.body).toMatchObject({
      id: 'acme',
      name: 'Acme Tenant',
      isolation_policy: 'shared_pool',
    });

    const provStatus = await send(instanceA.app, '/api/admin/tenants/acme/provisioning', {
      cookie,
    });
    expect({
      status: provStatus.body.status,
      current_step: provStatus.body.current_step,
      last_error_code: provStatus.body.last_error_code,
    }).toEqual({
      status: 'succeeded',
      current_step: 'tenant_active',
      last_error_code: null,
    });

    const tenantRow = coreDb
      .prepare('SELECT id, lifecycle_state, isolation_policy FROM tenants WHERE id = ?')
      .get('acme') as { id: string; lifecycle_state: string; isolation_policy: string } | undefined;
    expect(tenantRow).toEqual({
      id: 'acme',
      lifecycle_state: 'active',
      isolation_policy: 'shared_pool',
    });

    const registryProviders = (
      adminDb
        .prepare('SELECT DISTINCT provider FROM tenant_database_registry WHERE tenant_id = ?')
        .all('acme') as Array<{ provider: string }>
    ).map((r) => r.provider);
    expect(registryProviders).toEqual(['postgres']);

    const snapshotProviders = (
      adminDb
        .prepare(
          'SELECT DISTINCT backend_provider FROM tenant_runtime_registry_snapshots WHERE tenant_id = ?'
        )
        .all('acme') as Array<{ backend_provider: string }>
    ).map((r) => r.backend_provider);
    expect(snapshotProviders).toEqual(['postgres']);

    const phase = await readTenantRuntimeBootstrapPhase(adminAdapter, 'acme');
    expect(phase?.phase).toBe('enabled');
    expect(phase?.value.deployment).toEqual({
      issuerOrigin: 'https://acme.id.example.test',
      loginUiOrigin: 'https://acme.id.example.test',
      tokenFamilyId: TOKEN_FAMILY_ID,
    });

    const loginClient = coreDb
      .prepare('SELECT client_id FROM oauth_clients WHERE tenant_id = ? AND client_id = ?')
      .get('acme', 'login-ui') as { client_id: string } | undefined;
    expect(loginClient?.client_id).toBe('login-ui');

    const loginOrigin = coreDb
      .prepare('SELECT origin FROM web_origin_registry WHERE tenant_id = ? AND client_id = ?')
      .get('acme', 'login-ui') as { origin: string } | undefined;
    expect(loginOrigin?.origin).toBe('https://acme.id.example.test');

    const loginFlow = coreDb
      .prepare(
        "SELECT flow_id FROM flow_assignments WHERE tenant_id = ? AND target_type = 'tenant' AND flow_kind = 'login'"
      )
      .get('acme') as { flow_id: string } | undefined;
    expect(loginFlow?.flow_id).toBe('flow-passkey-login:acme');

    const info = await send(instanceA.app, '/api/admin/tenants/acme/info', { cookie });
    expect(info.status).toBe(200);
    expect(info.body).toMatchObject({
      issuer: 'https://acme.id.example.test',
      login_ui_url: 'https://acme.id.example.test/login',
    });
  }, 60_000);

  it('allows tenant-switched mutations via X-Tenant-Id without event port 503 rejections', async () => {
    auditedTenants.length = 0;
    const clientCreated = await send(instanceA.app, '/api/admin/clients', {
      cookie,
      tenantId: 'acme',
      body: {
        client_name: 'Acme RP',
        redirect_uris: ['https://acme-rp.example.test/callback'],
        grant_types: ['authorization_code'],
        token_endpoint_auth_method: 'client_secret_basic',
        enabled: false,
      },
    });
    expect(clientCreated.status).toBe(201);
    const clientId = (clientCreated.body.client as { client_id: string }).client_id;
    const row = coreDb
      .prepare('SELECT tenant_id, client_name FROM oauth_clients WHERE client_id = ?')
      .get(clientId) as { tenant_id: string; client_name: string } | undefined;
    expect(row).toEqual({ tenant_id: 'acme', client_name: 'Acme RP' });
    expect(auditedTenants.some((entry) => entry.tenantId === 'acme')).toBe(true);
  });

  it('automatically resumes a waiting_retry provisioning operation and prunes multi-tenant PII snapshots on a fresh cold-started runtime instance via the scheduled admin task', async () => {
    kms.state.failure = new Error('kms_transient_outage');
    const interrupted = await send(instanceA.app, '/api/admin/tenants', {
      cookie,
      body: {
        id: 'beta',
        name: 'Beta Tenant',
      },
    });
    kms.state.failure = null;
    expect(interrupted.status).toBe(202);

    const pendingRow = coreDb
      .prepare('SELECT lifecycle_state FROM tenants WHERE id = ?')
      .get('beta') as { lifecycle_state: string } | undefined;
    expect(pendingRow?.lifecycle_state).toBe('provisioning');

    const jobRow = adminDb
      .prepare(
        "SELECT status FROM admin_jobs WHERE job_type = 'tenant_provisioning' AND tenant_id = ?"
      )
      .get('beta') as { status: string } | undefined;
    expect(jobRow?.status).toBe('waiting_retry');

    // Seed an expired webhook snapshot on `acme` to prove the scheduled admin task prunes
    // non-default tenants as well.
    const realNow = Date.now();
    const expiredSnapshotJson = JSON.stringify({
      'evt-1': {
        account_id: 'account:user-acme-1',
        event_type: 'account.deleted',
        registration_state: 'registered',
        email_before_json: '"old@example.test"',
        email_after_json: null,
        created_at: realNow - 120_000,
        expires_at: realNow - 60_000,
      },
    });
    piiDb
      .prepare(
        `INSERT INTO account_pii_records (
           tenant_id, account_id, user_id, subject_id, webhook_snapshot_json, created_at, updated_at
         ) VALUES ('acme', 'account:user-acme-1', 'user-acme-1', 'subject:user-acme-1', ?, ?, ?)`
      )
      .run(expiredSnapshotJson, realNow, realNow);

    // Advance wall clock past the 15-second retry backoff without modifying `admin_jobs` directly,
    // and run the scheduled admin task on a brand-new cold-started runtime instance.
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => realNow + 20_000);
    const instanceB = runtime({ profile: 'm6_tenants', mode: 'read_write' });
    const taskState = new Map<string, string>();
    try {
      await runAwsAdminTaskTick({
        env: instanceB.admin.env(),
        tenantId: 'default',
        state: {
          get: async (k) => taskState.get(k) ?? null,
          put: async (k, v) => {
            taskState.set(k, v);
          },
        },
        log: { info: () => undefined, warn: () => undefined, error: () => undefined },
        nowMs: () => realNow + 20_000,
      });

      const activeRow = coreDb
        .prepare('SELECT lifecycle_state FROM tenants WHERE id = ?')
        .get('beta') as { lifecycle_state: string } | undefined;
      expect(activeRow?.lifecycle_state).toBe('active');

      const betaPhase = await readTenantRuntimeBootstrapPhase(adminAdapter, 'beta');
      expect(betaPhase?.phase).toBe('enabled');

      const prunedRow = piiDb
        .prepare(
          'SELECT webhook_snapshot_json FROM account_pii_records WHERE tenant_id = ? AND account_id = ?'
        )
        .get('acme', 'account:user-acme-1') as { webhook_snapshot_json: string | null } | undefined;
      expect(
        (
          JSON.parse(prunedRow?.webhook_snapshot_json ?? '{}') as {
            'evt-1'?: { email_before_json: string | null };
          }
        )['evt-1']?.email_before_json
      ).toBeNull();
    } finally {
      nowSpy.mockRestore();
      await instanceB.admin.close();
    }
  });

  it.each([
    ['when its row exists', 'delta', 1, 'tenant_seed'],
    ['before it becomes active', 'epsilon', 2, 'tenant_active'],
  ])(
    'tries a creation again whose move of the settings fence failed %s',
    async (_when, id, failing, step) => {
      const lifecycle = () =>
        coreDb.prepare('SELECT lifecycle_state FROM tenants WHERE id = ?').get(id);
      const fence = () =>
        adminDb
          .prepare(
            `SELECT epoch_or_version AS epoch FROM admin_coordination_state
              WHERE scope_id = '__platform__' AND state_key = 'settings_fence:sign_in_settings'`
          )
          .get() as { epoch: number };
      const start = fence().epoch;
      const execute = adminAdapter.execute.bind(adminAdapter);
      let moves = 0;
      const spy = vi.spyOn(adminAdapter, 'execute').mockImplementation((sql, params) => {
        if (sql.includes('epoch_or_version = admin_coordination_state.epoch_or_version + 1')) {
          moves += 1;
          if (moves === failing) return Promise.reject(new Error('connection refused'));
        }
        return execute(sql, params);
      });
      try {
        const created = await send(instanceA.app, '/api/admin/tenants', {
          cookie,
          body: { id, name: `Tenant ${id}` },
        });
        expect(created.status).toBe(202);
      } finally {
        spy.mockRestore();
      }
      expect(moves).toBe(failing);
      expect(lifecycle()).toEqual({ lifecycle_state: 'provisioning' });
      expect(
        adminDb
          .prepare(
            "SELECT status, current_step FROM admin_jobs WHERE job_type = 'tenant_provisioning' AND tenant_id = ?"
          )
          .get(id)
      ).toEqual({ status: 'waiting_retry', current_step: step });
      const saved = adminDb
        .prepare('SELECT COUNT(*) AS n FROM settings_documents WHERE tenant_id = ?')
        .get(id) as { n: number };
      expect(saved.n > 0).toBe(failing === 2);
      expect(fence().epoch).toBe(start + failing - 1);

      const later = Date.now() + 20_000;
      const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => later);
      try {
        await runAwsAdminTaskTick({
          env: instanceA.admin.env(),
          tenantId: 'default',
          state: { get: async () => null, put: async () => undefined },
          log: { info: () => undefined, warn: () => undefined, error: () => undefined },
          nowMs: () => later,
        });
      } finally {
        nowSpy.mockRestore();
      }
      expect(lifecycle()).toEqual({ lifecycle_state: 'active' });
      expect(fence().epoch).toBe(start + 2);
    }
  );

  it('advances seedSubstep monotonically across multiple slow deadline-limited ticks without repeating completed tenant_seed sub-steps', async () => {
    const baseNow = Date.now();
    // Fail initial synchronous attempt so scheduled ticks drive every step under tight simulated latency.
    kms.state.failure = new Error('kms_transient_outage');
    const created = await send(instanceA.app, '/api/admin/tenants', {
      cookie,
      body: {
        id: 'gamma',
        name: 'Gamma Tenant',
      },
    });
    kms.state.failure = null;
    expect(created.status).toBe(202);

    const instanceC = runtime({ profile: 'm6_tenants', mode: 'read_write' });
    const taskState = new Map<string, string>();
    const observedSubsteps: number[] = [];
    const observedSteps: string[] = [];
    try {
      // Simulate persistently slow clocks on every single tick: each clock read inside the 30 s
      // first-chance window advances by 10 s, so at most 1-2 sub-steps fit in a tick before yielding,
      // and after crossing the 30 s window the clock jumps past the 840 s tick so post-tick
      // provisioning cannot run either. Without persisted `seedSubstep`, this loop would stay stuck
      // inside `tenant_seed` forever.
      let tickOrigin = baseNow + 25_000;
      let completed = false;
      for (let tickIndex = 0; tickIndex < 20 && !completed; tickIndex += 1) {
        let callsInTick = 0;
        const startOfThisTick = tickOrigin;
        const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => startOfThisTick);
        try {
          await runAwsAdminTaskTick({
            env: instanceC.admin.env(),
            tenantId: 'default',
            state: {
              get: async (k) => taskState.get(k) ?? null,
              put: async (k, v) => {
                taskState.set(k, v);
              },
            },
            log: { info: () => undefined, warn: () => undefined, error: () => undefined },
            startedAtMs: startOfThisTick,
            nowMs: () => {
              callsInTick += 1;
              // Calls 1..7 advance by 4s each (0..24s < 30s budget, allowing ~2 sub-steps per tick);
              // calls 8..9 hit 32s (>= 30s budget) so the saga yields and records nextAttemptAt = +32s;
              // calls >= 10 jump past the 840s tick so post-tick provisioning does not run.
              if (callsInTick <= 7) {
                return startOfThisTick + (callsInTick - 1) * 4_000;
              }
              if (callsInTick <= 9) {
                return startOfThisTick + 32_000;
              }
              return startOfThisTick + 900_000;
            },
          });
        } finally {
          nowSpy.mockRestore();
        }

        const jobRow = adminDb
          .prepare(
            "SELECT status, current_step, error_code, result FROM admin_jobs WHERE job_type = 'tenant_provisioning' AND tenant_id = ?"
          )
          .get('gamma') as
          | {
              status: string;
              current_step: string;
              error_code: string | null;
              result: string | null;
            }
          | undefined;
        if (!jobRow) throw new Error('expected_provisioning_job_row');
        expect(jobRow.error_code).toBeNull();
        const parsedResult = JSON.parse(jobRow.result ?? '{}') as {
          seedSubstep?: number | null;
        };
        observedSteps.push(jobRow.current_step);
        if (jobRow.current_step === 'tenant_seed') {
          observedSubsteps.push(parsedResult.seedSubstep ?? 0);
        }
        if (jobRow.status === 'succeeded') {
          expect(parsedResult.seedSubstep).toBeNull();
          completed = true;
        }
        tickOrigin = startOfThisTick + 35_000;
      }

      expect(completed).toBe(true);
      // Verify `tenant_seed` took multiple ticks and advanced `seedSubstep` strictly upward each tick.
      expect(observedSubsteps.length).toBeGreaterThanOrEqual(2);
      for (let i = 1; i < observedSubsteps.length; i += 1) {
        const current = observedSubsteps[i] ?? -1;
        const previous = observedSubsteps[i - 1] ?? -1;
        expect(current).toBeGreaterThan(previous);
      }

      const finalOp = await send(instanceA.app, '/api/admin/tenants/gamma/provisioning', {
        cookie,
      });
      expect({
        status: finalOp.body.status,
        current_step: finalOp.body.current_step,
        last_error_code: finalOp.body.last_error_code,
      }).toEqual({
        status: 'succeeded',
        current_step: 'tenant_active',
        last_error_code: null,
      });
    } finally {
      await instanceC.admin.close();
    }
  });
});
