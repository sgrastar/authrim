/**
 * Creation order versus the Core-row-lock writes (K3, spec §4 "Creation order"), over real
 * SQLite stores with the Core and PII D1 migrations: a creation path writes the Core account
 * before it begins any group-input boundary or other subject-keyed Core write, so the K3 guard on
 * those writes always finds the account (K3 is on).
 *
 * CSV import, new user:
 * - the Core account exists (unpublished) when the boundary is begun, custom fields are written
 *   inside it, the boundary is settled and the input revision bumped, then the row is published;
 * - a crash right after the Core account write leaves the account unpublished with no boundary
 *   and no custom fields; the retried row (same operation) completes it: one account, custom
 *   fields present, boundary settled, input revision bumped;
 * - a replay after a deletion accepted in between is refused before any K3 write.
 *
 * Admin create (`adminUserCreateHandler`) and SCIM create (`POST /scim/v2/Users`), each through
 * its own inline authoritative write with the producer mocked as above: a new account succeeds
 * with its boundary begun after the Core row; a crash after the Core write is completed by the
 * durable replay; a replay after a deletion accepted in between is refused and writes nothing.
 *
 * The other creation paths (ar-auth sign-up/JIT/invitation, ar-saml JIT, ar-bridge social JIT)
 * are covered by the static `k3-callers-after-account` test in ar-lib-core (the Core account
 * write comes before every K3 call in source order) plus their own package tests; they are not
 * driven here.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AccountDirectoryPublication, DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';
import { openGuestStore } from './helpers/guest-erasure-fixture';

const TENANT = 'tenant-a';
const USER = 'csv-user';
const ACCOUNT = `account:${USER}`;

const state = vi.hoisted(() => ({
  /** The creation operation of the row exists (a retried row resumes it). */
  prior: false,
  /** Fail the first group-input boundary begin: a crash right after the Core account write. */
  crashAtBoundary: false,
  core: null as unknown as DatabaseAdapter,
  pii: null as unknown as DatabaseAdapter,
  metadata: null as unknown as DatabaseAdapter,
  /** The operation the durable write resumes (fixed by the first attempt, as its record is). */
  operationId: null as string | null,
  events: [] as string[],
}));

vi.mock('../account-lifecycle-audit', async () =>
  (await import('./helpers/test-lifecycle-audit')).lifecycleAuditModuleMock()
);
vi.mock('../account-creation-operation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-creation-operation')>()),
  AccountCreationOperationRepository: class {
    async findForActor() {
      return state.prior ? { status: 'writing' } : null;
    }
    // The admin create's look for a re-send of a creation refused with a conflict: none here.
    async findByIdempotencyKeys() {
      return [];
    }
  },
}));
vi.mock('../cross-shard-account-list', () => ({
  CrossShardAccountExactSearchService: class {
    find() {
      return Promise.resolve([]);
    }
  },
}));
// The durable directory write: the authoritative write on the account's stores, then the
// publication (only after `writeAuthoritative` returns). A failed write leaves the operation for
// the job's retry of the row.
vi.mock('../account-directory-producer', () => ({
  executeDurableInitialAccountDirectoryWrite: async (
    _env: unknown,
    input: { tenantId: string; candidateOperationId: string; idempotencyKey: string },
    dependencies: {
      writeAuthoritative(context: {
        publication: AccountDirectoryPublication;
        tenantCoreUsers: DatabaseAdapter;
        tenantPii: DatabaseAdapter;
      }): Promise<void>;
    }
  ) => {
    state.prior = true;
    state.operationId ??= input.candidateOperationId;
    const { createLookupBlindIndex } = await import('@authrim/ar-lib-core');
    const publication: AccountDirectoryPublication = {
      operationId: state.operationId,
      tenantId: input.tenantId,
      accountId: ACCOUNT,
      idempotencyKey: input.idempotencyKey,
      routeProjection: {
        schemaVersion: 1,
        accountRouteGeneration: 1,
        residencyPolicyId: 'builtin:residency:default',
        targets: [
          {
            dataRole: 'tenant_core/users',
            residencyPartition: 'default',
            shardId: 'users-a',
            bindingRef: 'TENANT_CORE_USERS_A',
            requiredBindingRouteGeneration: 1,
          },
          {
            dataRole: 'tenant_pii',
            residencyPartition: 'default',
            shardId: 'pii-a',
            bindingRef: 'TENANT_PII_A',
            requiredBindingRouteGeneration: 1,
          },
        ],
      },
      indexes: [
        await createLookupBlindIndex('account_id', ACCOUNT, {
          generation: 1,
          secret: '0123456789abcdef0123456789abcdef',
        }),
      ],
    };
    await dependencies.writeAuthoritative({
      publication,
      tenantCoreUsers: state.core,
      tenantPii: state.pii,
    });
    // The publication makes the account visible (what the producer's publish step does).
    await state.core.execute(
      `UPDATE identity_accounts SET directory_publication_state = 'active'
        WHERE tenant_id = ? AND user_id = ?`,
      [input.tenantId, USER]
    );
    state.events.push('publish');
    return { delivery: { status: 201 }, operation: { userId: USER }, publication };
  },
  resolveInitialAccountDirectoryWriteTargets: async () => ({
    tenantCoreUsers: state.core,
    tenantPii: state.pii,
  }),
}));
vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: async () => {} }));
// SCIM create: the token check passes (the token is not what is tested), audit is a no-op, and
// the custom field arrives as the inbound mapping hands it over.
vi.mock('@authrim/ar-lib-scim', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-scim')>()),
  scimAuthMiddleware: async (_c: unknown, next: () => Promise<void>) => next(),
  logScimAudit: () => {},
}));
vi.mock('../scim-settings', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../scim-settings')>()),
  getScimInboundSettings: async () => ({ enabled: true, usersEnabled: true, groupsEnabled: true }),
}));
vi.mock('../scim-identity-mapping', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../scim-identity-mapping')>()),
  // The tenant's inbound Mapping Set is not under test: it hands over a fixed user.
  applyScimInboundIdentityMapping: async () => ({
    email: 'person@example.com',
    email_verified: 0,
    preferred_username: 'person@example.com',
    custom_attributes_json: JSON.stringify({ employee_code: 'E1' }),
  }),
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  generateUserIdFromSettings: async () => USER,
  // Admin create: the tenant, its custom-claim schemas (tenant metadata), the address check.
  getTenantIdFromContext: () => TENANT,
  resolveCustomClaimRuntimeSourcesFromEnv: async () => ({
    schemaDb: state.metadata,
    piiDb: state.pii,
  }),
  createAuthContextFromHono: () => ({ coreAdapter: state.metadata }),
  hasPIIDatabase: () => true,
  checkEmailRegistration: async () => 'available',
  resolveTenantPolicyInitialAssurance: async () => null,
  invalidateUserCache: async () => {},
  // The lifecycle settles through the account authentication state service; here only its place
  // in the order is observed.
  syncUserLifecycleState: async () => {
    state.events.push('lifecycle');
    return { lifecycleState: 'active', missingRequiredFields: [] };
  },
}));

import { Hono } from 'hono';
import { processImportedRow } from '../user-import-jobs';
import { adminUserCreateHandler } from '../admin-users';
import scimApp from '../scim';

describe('account creation writes the Core account before any K3 write', () => {
  let core: ReturnType<typeof openCoreStore>;
  let metadata: ReturnType<typeof openCoreStore>;
  let pii: ReturnType<typeof openGuestStore>;

  /** The account's Core store, observing every group-input boundary begin. */
  function observedCore(adapter: DatabaseAdapter): DatabaseAdapter {
    return {
      ...adapter,
      batch: async (statements, options) => {
        const begin = statements.some(
          ({ sql }) =>
            sql.startsWith('INSERT INTO dynamic_group_evaluations') && sql.includes("'writing'")
        );
        if (begin) {
          const account = core.db
            .prepare(
              `SELECT directory_publication_state AS publication FROM identity_accounts
                WHERE tenant_id = ? AND user_id = ?`
            )
            .get(TENANT, USER) as { publication: string } | undefined;
          state.events.push(`boundary-begin:account=${account?.publication ?? 'absent'}`);
          if (state.crashAtBoundary) {
            state.crashAtBoundary = false;
            throw new Error('injected crash after the Core account write');
          }
        }
        return adapter.batch(statements, options);
      },
    };
  }

  const runtime = () => ({
    tenantId: TENANT,
    jobId: 'job-a',
    importedAt: 1_800_000_000,
    env: {
      SESSION_REVOCATION_STORE: {
        idFromName: (name: string) => name,
        get: () => ({
          getAccountStateRpc: async () => ({ lifecycle: 'active' }),
          adoptCoreLifecycleRpc: async (...args: unknown[]) => ({
            state: { lifecycle: args[3], revokedAfterMs: null },
            endedSessions: [],
            changed: false,
          }),
        }),
      },
    } as unknown as Env,
    metadata: metadata.adapter,
  });
  const options = { skip_header: true, on_duplicate: 'error' as const, validate_only: false };
  const record = { email: 'person@example.com', employee_code: 'E1' };

  const account = () =>
    core.db
      .prepare(
        `SELECT COUNT(*) AS n, MAX(custom_fields_json) AS custom
           FROM identity_accounts WHERE tenant_id = ? AND user_id = ?`
      )
      .get(TENANT, USER) as { n: number; custom: string | null };
  const boundaries = () =>
    core.db
      .prepare(
        `SELECT status FROM dynamic_group_evaluations
          WHERE tenant_id = ? AND user_id = ? AND eval_key LIKE 'boundary:%'`
      )
      .all(TENANT, USER);
  const inputRevision = () =>
    (
      core.db
        .prepare(
          `SELECT input_revision AS revision FROM dynamic_group_evaluations
            WHERE tenant_id = ? AND eval_kind = 'user_evaluation' AND eval_key = ?`
        )
        .get(TENANT, USER) as { revision: number } | undefined
    )?.revision ?? 0;

  beforeEach(() => {
    state.prior = false;
    state.crashAtBoundary = false;
    state.operationId = null;
    state.events = [];
    core = openCoreStore(TENANT);
    metadata = openCoreStore(TENANT);
    pii = openGuestStore('pii');
    state.core = observedCore(core.adapter);
    state.pii = pii.adapter;
    state.metadata = metadata.adapter;
    metadata.db
      .prepare(
        `INSERT INTO custom_claim_schemas (
           id, tenant_id, field_key, display_label, field_type, cardinality, is_pii, is_required,
           is_active, operation_status, validation_rules, created_at, updated_at
         ) VALUES ('schema-employee_code', ?, 'employee_code', 'Employee code', 'string',
           'single', 0, 0, 1, 'active', NULL, 1, 1)`
      )
      .run(TENANT);
  });

  it('CSV import, new user: the account exists before the boundary that writes its custom fields', async () => {
    const result = await processImportedRow(runtime(), record, 2, options);

    expect(result).toMatchObject({ outcome: 'created', userId: USER });
    // Every boundary (the creation's own and the custom fields' nested one) is begun with the
    // Core account present and still unpublished; publication comes last.
    expect(state.events).toEqual([
      'boundary-begin:account=pending',
      'boundary-begin:account=pending',
      'lifecycle',
      'publish',
    ]);
    expect(account().n).toBe(1);
    expect(JSON.parse(account().custom ?? '{}')).toMatchObject({
      employee_code: expect.objectContaining({ value: 'E1' }) as unknown,
    });
    expect(boundaries()).toEqual([]);
    expect(inputRevision()).toBeGreaterThan(0);
  });

  it('CSV import, crash right after the Core account write: the retried row completes the account', async () => {
    state.crashAtBoundary = true;

    await expect(processImportedRow(runtime(), record, 2, options)).rejects.toThrow(
      'injected crash after the Core account write'
    );
    // The account and its PII exist, unpublished; no boundary row and no custom fields.
    expect(state.events).toEqual(['boundary-begin:account=pending']);
    expect(account()).toEqual({ n: 1, custom: expect.not.stringContaining('E1') as unknown });
    expect(boundaries()).toEqual([]);
    const revisionBefore = inputRevision();

    state.events = [];
    const result = await processImportedRow(runtime(), record, 2, options);

    expect(result).toMatchObject({ outcome: 'created', userId: USER });
    expect(state.events).toEqual([
      'boundary-begin:account=pending',
      'boundary-begin:account=pending',
      'lifecycle',
      'publish',
    ]);
    expect(account().n).toBe(1);
    expect(JSON.parse(account().custom ?? '{}')).toMatchObject({
      employee_code: expect.objectContaining({ value: 'E1' }) as unknown,
    });
    expect(boundaries()).toEqual([]);
    expect(inputRevision()).toBeGreaterThan(revisionBefore);
  });

  it('CSV import, K3 on: each boundary takes the subject lock and the account is live when it does', async () => {
    const locks: string[] = [];
    const observed = state.core;
    state.core = {
      ...observed,
      batch: async (statements, batchOptions) => {
        for (const { sql, params } of statements) {
          if (sql.startsWith('UPDATE identity_accounts SET updated_at = updated_at'))
            locks.push(String(params?.[1]));
        }
        return observed.batch(statements, batchOptions);
      },
    };

    await expect(processImportedRow(runtime(), record, 2, options)).resolves.toMatchObject({
      outcome: 'created',
    });
    // Both boundaries (begin and settle each) locked this subject.
    expect(locks.length).toBeGreaterThanOrEqual(4);
    expect(new Set(locks)).toEqual(new Set([USER]));
  });

  it('CSV import, replay after a deletion accepted in between: refused, nothing written', async () => {
    state.crashAtBoundary = true;
    await expect(processImportedRow(runtime(), record, 2, options)).rejects.toThrow(
      'injected crash after the Core account write'
    );
    const revisionBefore = inputRevision();
    // The deletion's acceptance of the unpublished account.
    core.db
      .prepare(
        `UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE tenant_id = ? AND user_id = ?`
      )
      .run(TENANT, USER);
    state.events = [];

    await expect(processImportedRow(runtime(), record, 2, options)).rejects.toThrow(
      'canonical_account_removed'
    );
    // Refused before any boundary: no custom fields, no boundary row, no revision bump, and the
    // account is not published.
    expect(state.events).toEqual([]);
    expect(account()).toEqual({ n: 1, custom: expect.not.stringContaining('E1') as unknown });
    expect(boundaries()).toEqual([]);
    expect(inputRevision()).toBe(revisionBefore);
  });

  describe('admin create (K3 on)', () => {
    const app = new Hono();
    app.use(async (c, next) => {
      (c as unknown as { set(key: string, value: unknown): void }).set('adminAuth', {
        userId: 'admin-1',
        actorId: 'admin-1',
      });
      await next();
    });
    app.post('/users', adminUserCreateHandler as never);
    const create = () =>
      app.request(
        '/users',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'Idempotency-Key': 'admin-create-1' },
          body: JSON.stringify({ email: 'person@example.com', employee_code: 'E1' }),
        },
        runtime().env
      );

    it('a new account succeeds, the account written before every boundary', async () => {
      const response = await create();
      expect(response.status).toBe(201);
      // Admin create has one boundary: the custom fields' own (write-validator).
      expect(state.events).toEqual(['boundary-begin:account=pending', 'lifecycle', 'publish']);
      expect(account().n).toBe(1);
      expect(JSON.parse(account().custom ?? '{}')).toMatchObject({
        employee_code: expect.objectContaining({ value: 'E1' }) as unknown,
      });
      expect(boundaries()).toEqual([]);
      expect(inputRevision()).toBeGreaterThan(0);
    });

    it('crash after the Core account write: the durable replay completes it', async () => {
      state.crashAtBoundary = true;
      expect((await create()).status).toBe(500);
      expect(account()).toEqual({ n: 1, custom: expect.not.stringContaining('E1') as unknown });
      state.events = [];

      expect((await create()).status).toBe(201);
      // Admin create has one boundary: the custom fields' own (write-validator).
      expect(state.events).toEqual(['boundary-begin:account=pending', 'lifecycle', 'publish']);
      expect(account().n).toBe(1);
      expect(JSON.parse(account().custom ?? '{}')).toMatchObject({
        employee_code: expect.objectContaining({ value: 'E1' }) as unknown,
      });
      expect(boundaries()).toEqual([]);
    });

    it('replay after a deletion accepted in between: refused, nothing written', async () => {
      state.crashAtBoundary = true;
      expect((await create()).status).toBe(500);
      const revisionBefore = inputRevision();
      core.db
        .prepare(
          `UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE tenant_id = ? AND user_id = ?`
        )
        .run(TENANT, USER);
      state.events = [];

      const response = await create();
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(state.events).toEqual([]);
      expect(account()).toEqual({ n: 1, custom: expect.not.stringContaining('E1') as unknown });
      expect(boundaries()).toEqual([]);
      expect(inputRevision()).toBe(revisionBefore);
    });
  });

  describe('SCIM create (K3 on)', () => {
    const create = () =>
      scimApp.request(
        '/Users',
        {
          method: 'POST',
          headers: {
            'Content-Type': 'application/scim+json',
            Authorization: 'Bearer scim-token-1',
            'Idempotency-Key': 'scim-create-key-1',
          },
          body: JSON.stringify({
            schemas: ['urn:ietf:params:scim:schemas:core:2.0:User'],
            userName: 'person@example.com',
            emails: [{ value: 'person@example.com', primary: true }],
          }),
        },
        runtime().env
      );

    it('a new account succeeds, the account written before every boundary', async () => {
      const response = await create();
      expect(response.status).toBe(201);
      expect(state.events).toEqual(['boundary-begin:account=pending', 'lifecycle', 'publish']);
      expect(account().n).toBe(1);
      expect(JSON.parse(account().custom ?? '{}')).toMatchObject({
        employee_code: expect.objectContaining({ value: 'E1' }) as unknown,
      });
      expect(boundaries()).toEqual([]);
      expect(inputRevision()).toBeGreaterThan(0);
    });

    it('crash after the Core account write: the durable replay completes it', async () => {
      state.crashAtBoundary = true;
      expect((await create()).status).toBe(500);
      expect(account()).toEqual({ n: 1, custom: expect.not.stringContaining('E1') as unknown });
      state.events = [];

      expect((await create()).status).toBe(201);
      expect(state.events).toEqual(['boundary-begin:account=pending', 'lifecycle', 'publish']);
      expect(account().n).toBe(1);
      expect(JSON.parse(account().custom ?? '{}')).toMatchObject({
        employee_code: expect.objectContaining({ value: 'E1' }) as unknown,
      });
      expect(boundaries()).toEqual([]);
    });

    it('replay after a deletion accepted in between: refused, nothing written', async () => {
      state.crashAtBoundary = true;
      expect((await create()).status).toBe(500);
      const revisionBefore = inputRevision();
      core.db
        .prepare(
          `UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE tenant_id = ? AND user_id = ?`
        )
        .run(TENANT, USER);
      state.events = [];

      expect((await create()).status).toBeGreaterThanOrEqual(400);
      expect(state.events).toEqual([]);
      expect(account()).toEqual({ n: 1, custom: expect.not.stringContaining('E1') as unknown });
      expect(boundaries()).toEqual([]);
      expect(inputRevision()).toBe(revisionBefore);
    });
  });
});
