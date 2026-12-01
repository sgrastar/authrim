import { Hono, Context } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  CanonicalIdentityRepository,
  CanonicalRuntimeUserWriter,
  type DatabaseAdapter,
  type Env,
  type AccountDirectoryPublication,
} from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';
import { openGuestStore } from './helpers/guest-erasure-fixture';
import { d1OverSqlite } from './helpers/d1-over-sqlite';

const sources = vi.hoisted(() => ({
  core: null as DatabaseAdapter | null,
  pii: null as DatabaseAdapter | null,
  metadata: null as DatabaseAdapter | null,
  lookup: null as D1Database | null,
  audit: vi.fn(),
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  resolveCustomClaimRuntimeSourcesFromEnv: async () => ({
    nonPiiDb: sources.core,
    piiDb: sources.pii,
    schemaDb: sources.metadata,
  }),
  checkEmailRegistration: async () => 'allowed',
  invalidateUserCache: vi.fn(async () => {}),
  publishEvent: vi.fn(async () => {}),
}));
vi.mock('../lookup-hmac-runtime', () => ({
  loadLookupHmacRuntimeKeys: async () => ({
    readKeys: [{ generation: 1, secret: 'a'.repeat(32) }],
    writeKeys: [{ generation: 1, secret: 'a'.repeat(32) }],
  }),
}));
vi.mock('../lookup-bucket-write-route', () => ({
  createLookupBucketWriteResolver: async () => async () => sources.lookup,
}));
vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: sources.audit }));
import { adminUserUpdateHandler } from '../admin-users';
import { addAccountEmail, addVerifiedAccountEmail } from '../account-identifier-replacement';

describe('administrator initial email addition over real SQL and the real addition workflow', () => {
  let core: ReturnType<typeof openCoreStore>;
  let metadata: ReturnType<typeof openCoreStore>;
  let pii: ReturnType<typeof openGuestStore>;
  let lookup: ReturnType<typeof openGuestStore>;
  let app: Hono<{ Bindings: Env }>;
  let context: Context<{ Bindings: Env }>;
  const routeProjection = {
    schemaVersion: 1,
    accountRouteGeneration: 1,
    residencyPolicyId: 'default-policy',
    targets: [
      {
        dataRole: 'tenant_core/users' as const,
        residencyPartition: 'default',
        shardId: 'users-1',
        bindingRef: 'TDB_USERS_1',
        requiredBindingRouteGeneration: 1,
      },
    ],
  };
  const directory = vi.fn(async (publication: AccountDirectoryPublication) => {
    core.db
      .prepare(
        "UPDATE account_routing_outbox SET status='succeeded' WHERE account_id=? AND event_kind='identifier_added'"
      )
      .run(publication.accountId);
    return {
      status: 201 as const,
      operationId: publication.operationId,
      accountId: publication.accountId,
    };
  });
  const env = {
    ACCOUNT_DIRECTORY: { publishAccountDirectory: directory },
    SESSION_REVOCATION_STORE: {
      idFromName: (name: string) => name,
      get: () => ({ getAccountStateRpc: async () => ({ lifecycle: 'active' }) }),
    },
  } as unknown as Env;
  beforeEach(async () => {
    vi.clearAllMocks();
    core = openCoreStore();
    metadata = openCoreStore();
    pii = openGuestStore('pii');
    lookup = openGuestStore('lookup');
    sources.core = core.adapter;
    sources.pii = pii.adapter;
    sources.metadata = metadata.adapter;
    const binding = d1OverSqlite(lookup.db);
    sources.lookup = { ...binding, withSession: () => binding } as unknown as D1Database;
    await new CanonicalRuntimeUserWriter(
      new CanonicalIdentityRepository(core.adapter, 'tenant-a'),
      pii.adapter
    ).createFromRuntimeUser({
      tenantId: 'tenant-a',
      userId: 'user-a',
      active: true,
      userType: 'end_user',
      emailVerified: false,
      piiFields: { email: true, name: true },
      sensitiveValues: { email: '', name: 'Original' },
    });
    core.db.exec(
      "UPDATE identity_accounts SET directory_publication_state='active', account_route_generation=1"
    );
    metadata.db.exec(`INSERT INTO custom_claim_schemas
      (id,tenant_id,field_key,display_label,field_type,cardinality,is_pii,is_active,operation_status,created_at,updated_at)
      VALUES ('email-schema','tenant-a','email','Email','string','single',1,1,'active',1,1)`);
    const variables = {
      tenantId: 'tenant-a',
      adminAuth: {
        tenantId: 'tenant-a',
        actorId: 'admin-a',
        userId: 'admin-a',
        roles: ['tenant_admin'],
        permissions: ['admin:users:write'],
      },
      accountDataContext: {
        tenantId: 'tenant-a',
        accountId: 'account:user-a',
        legacyUserId: 'user-a',
        coreDb: core.adapter,
        piiDb: pii.adapter,
        membership: { routeProjection },
        userCacheScope: 'test-user-a',
        piiCacheMode: 'none',
      },
    };
    const attach = (target: { set(key: string, value: unknown): void }) => {
      for (const [key, value] of Object.entries(variables)) target.set(key, value);
    };
    context = new Context<{ Bindings: Env }>(new Request('https://admin.example/fixture'), { env });
    attach(context);
    app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      attach(c);
      await next();
    });
    app.put('/api/admin/users/:id', adminUserUpdateHandler);
  });
  afterEach(() => {
    core.db.close();
    metadata.db.close();
    pii.db.close();
    lookup.db.close();
  });
  const save = (key = 'admin-email-save-1') =>
    app.request(
      'https://admin.example/api/admin/users/user-a',
      {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json', 'Idempotency-Key': key },
        body: JSON.stringify({ email: 'new@example.test' }),
      },
      env
    );

  it.each(['', null, undefined])(
    'replaces the stored empty value %j, remains unverified, and retries after a reload',
    async (initial) => {
      if (initial === undefined)
        pii.db.exec("DELETE FROM identity_sensitive_values WHERE value_key='email'");
      else
        pii.db
          .prepare("UPDATE identity_sensitive_values SET value_json=? WHERE value_key='email'")
          .run(JSON.stringify(initial));
      const result = await save();
      expect(await result.clone().json()).toMatchObject({
        user: { email: 'new@example.test', email_verified: 0 },
      });
      expect(result.status).toBe(200);
      expect(
        pii.db
          .prepare("SELECT value_json FROM identity_sensitive_values WHERE value_key='email'")
          .get()
      ).toEqual({ value_json: JSON.stringify('new@example.test') });
      expect(
        core.db
          .prepare("SELECT verification_state FROM contact_points WHERE contact_type='email'")
          .get()
      ).toEqual({ verification_state: 'unverified' });
      expect(
        lookup.db
          .prepare(
            "SELECT count(*) AS total FROM lookup_identifier_reservations WHERE index_kind='email_exact'"
          )
          .get()
      ).toEqual({ total: 1 });
      const second = await save('admin-email-reloaded-key');
      expect(second.status).toBe(200);
      expect(
        core.db
          .prepare(
            "SELECT count(*) AS total FROM account_routing_outbox WHERE event_kind='identifier_added'"
          )
          .get()
      ).toEqual({ total: 1 });
      expect(
        pii.db
          .prepare(
            "SELECT count(*) AS total FROM account_webhook_snapshots WHERE event_type='account.email.changed'"
          )
          .get()
      ).toEqual({ total: 1 });
    }
  );
  it('finishes the same publication after a PII write interruption and a new form request key', async () => {
    const batch = pii.adapter.batch.bind(pii.adapter);
    let interrupted = false;
    pii.adapter.batch = async (statements) => {
      if (
        !interrupted &&
        statements.some((statement) =>
          statement.sql.includes('INSERT INTO identity_sensitive_values')
        )
      ) {
        interrupted = true;
        throw new Error('simulated_pii_write_interruption');
      }
      return batch(statements);
    };
    expect((await save()).status).toBe(500);
    expect(directory).toHaveBeenCalledOnce();
    expect((await save('admin-reloaded-after-interruption')).status).toBe(200);
    expect(directory).toHaveBeenCalledOnce();
    expect(
      core.db
        .prepare(
          "SELECT count(*) AS total FROM account_routing_outbox WHERE event_kind='identifier_added'"
        )
        .get()
    ).toEqual({ total: 1 });
    expect(
      pii.db
        .prepare(
          "SELECT count(*) AS total FROM account_webhook_snapshots WHERE event_type='account.email.changed'"
        )
        .get()
    ).toEqual({ total: 1 });
  });

  it('retains the existing protection against overwriting a different nonempty address', async () => {
    pii.db
      .prepare("UPDATE identity_sensitive_values SET value_json=? WHERE value_key='email'")
      .run(JSON.stringify('existing@example.test'));
    await expect(
      addAccountEmail(context, {
        tenantId: 'tenant-a',
        accountId: 'user-a',
        challengeId: 'identifier-replacement-conflicting-addition',
        email: 'new@example.test',
        idempotencyKeySha256: 'a'.repeat(64),
        verified: false,
      })
    ).rejects.toThrow('account_email_addition_authoritative_conflict');
    expect(
      pii.db
        .prepare("SELECT value_json FROM identity_sensitive_values WHERE value_key='email'")
        .get()
    ).toEqual({ value_json: JSON.stringify('existing@example.test') });
    expect(pii.db.prepare('SELECT count(*) AS total FROM account_webhook_snapshots').get()).toEqual(
      { total: 0 }
    );
  });

  it('keeps ownership-verified self-service additions verified', async () => {
    await addVerifiedAccountEmail(context, {
      tenantId: 'tenant-a',
      accountId: 'user-a',
      challengeId: 'identifier-replacement-self-service-addition',
      email: 'new@example.test',
      idempotencyKeySha256: 'b'.repeat(64),
    });
    expect(
      core.db
        .prepare("SELECT verification_state FROM contact_points WHERE contact_type='email'")
        .get()
    ).toEqual({ verification_state: 'verified' });
    expect(
      pii.db
        .prepare('SELECT email_before_json,email_after_json FROM account_webhook_snapshots')
        .get()
    ).toEqual({ email_before_json: 'null', email_after_json: JSON.stringify('new@example.test') });
  });
});
