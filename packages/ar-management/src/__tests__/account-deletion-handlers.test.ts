/**
 * The Admin API's routed delete and anonymize over the deletion runner (spec S6 PR 2a §7), at
 * handler level over the real schemas (account-deletion-fixture): the request time is taken at
 * handler entry, the account is resolved with purpose `account_delete`, the runner's result is
 * mapped (completed 200, accepted 202 with the deletion id, refusals 409 with their codes), a
 * failure after acceptance converges to 202, and the logout of the sessions the deletion ends is
 * named after the administrator (the anonymized user by its hash only).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { systemLifecycleAuditActor, type Env } from '@authrim/ar-lib-core';
import type { AccountDeletionPorts } from '../account-deletion-runner';
import { deletionFixture, TENANT, type DeletionFixture } from './helpers/account-deletion-fixture';
import { adminOpenApiSchemas, shapeErrors } from './helpers/openapi-shape';

const state = vi.hoisted(() => ({
  /** Runs inside the route resolution (a concurrent request committing meanwhile). */
  onResolve: null as null | (() => void),
  purposes: [] as string[],
  routes: null as null | Array<Record<string, unknown>>,
  deletionInputs: [] as Array<Record<string, unknown>>,
  adminAudits: [] as Array<Record<string, unknown>>,
  /** The handler's admin operation audit write fails. */
  auditFails: false,
  /** Admin operation audits asked for while auditFails (they throw). */
  failedAuditAttempts: 0,
  /** The PII database the handler reads through is down. */
  piiDown: false,
  enqueued: [] as Array<Record<string, unknown>>,
}));
const harness: {
  fixture: DeletionFixture;
  portOverrides: Partial<AccountDeletionPorts>;
  /** The directory worker completes the account's removal rows at once. */
  directoryCompletes: boolean;
} = vi.hoisted(() => ({
  fixture: null as unknown as DeletionFixture,
  portOverrides: {},
  directoryCompletes: false,
}));

vi.mock('@authrim/ar-lib-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@authrim/ar-lib-core')>()),
  getTenantIdFromContext: () => 'tenant-a',
  getTenantMetadataContextFromHono: () => ({ tenantId: 'tenant-a' }),
}));
vi.mock('../tenant-routed-storage', () => ({ usesRoutedAccountStorage: () => true }));
vi.mock('../cross-shard-account-list', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../cross-shard-account-list')>()),
  CrossShardAccountExactSearchService: class {
    async find(input: { identifier: string; purpose: string }) {
      state.purposes.push(input.purpose);
      state.onResolve?.();
      return (
        state.routes ?? [
          {
            id: `account:${input.identifier}`,
            legacyUserId: input.identifier,
            tenantId: 'tenant-a',
            accountType: 'user',
            lifecycleState: 'active',
            displayLabel: null,
            createdAt: 1,
            coreBindingRef: 'TDB_CORE',
            piiBindingRef: 'TDB_PII',
          },
        ]
      );
    }
  },
}));
vi.mock('../account-lifecycle-audit', async (importOriginal) => {
  const { systemLifecycleAuditActor: actor } =
    await vi.importActual<typeof import('@authrim/ar-lib-core')>('@authrim/ar-lib-core');
  return {
    ...(await importOriginal<typeof import('../account-lifecycle-audit')>()),
    accountLifecycleAuditFromContext: async () => ({ actor: actor('test-admin') }),
  };
});
vi.mock('../admin-operation-audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../admin-operation-audit')>()),
  recordAdminOperationAudit: async (_c: unknown, entry: Record<string, unknown>) => {
    if (state.auditFails) {
      state.failedAuditAttempts += 1;
      throw new Error('admin_audit_unavailable');
    }
    state.adminAudits.push(entry);
  },
}));
vi.mock('../account-tombstone-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-tombstone-write')>()),
  // The address's keyed fingerprint, as a recognisable stand-in.
  prepareAccountTombstone: async (_env: unknown, input: { email?: string | null }) => ({
    emailBlindIndex: input.email ? `index:${input.email.toLowerCase()}` : null,
    retentionDays: 30,
  }),
}));
// The runner over the fixture's stores (its env ports are covered at the end of this file).
vi.mock('../account-deletion', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../account-deletion')>();
  return {
    ...actual,
    deleteAccount: async (env: Env, input: Parameters<typeof actual.deleteAccount>[1]) => {
      state.deletionInputs.push(input as unknown as Record<string, unknown>);
      const fixture = harness.fixture;
      return actual.deleteAccount(env, {
        ...input,
        ports: fixture.ports(
          {
            ...(harness.directoryCompletes
              ? {
                  attemptImmediate: async () => {
                    fixture.core.db
                      .prepare(
                        `UPDATE core_event_outbox SET status = 'succeeded', completed_at = 1
                          WHERE outbox_kind = 'account_routing' AND event_type = 'account_deleted'`
                      )
                      .run();
                  },
                }
              : {}),
            ...harness.portOverrides,
          },
          input.userId
        ),
      });
    },
  };
});
vi.mock('../session-end-logout', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../session-end-logout')>()),
  enqueueSessionEndLogout: async (_env: unknown, input: Record<string, unknown>) => {
    state.enqueued.push(input);
    return ['job-1'];
  },
  auditSessionEndLogoutStarted: async () => undefined,
}));

const { adminUserDeleteHandler } = await import('../admin-users');
const { adminUserAnonymizeHandler } = await import('../admin');
const { accountDeletionPortsFromEnv } = await import('../account-deletion-recovery');
const { accountDeletionRefusalResponse } = await import('../account-deletion-http');

// The asymmetric matchers, typed (they are `any`).
const containing = (value: object): unknown => expect.objectContaining(value);
const matching = (pattern: RegExp): unknown => expect.stringMatching(pattern);

let fixture: DeletionFixture;
let clock: number;

function app() {
  const hono = new Hono<{ Bindings: Env }>();
  hono.use('*', async (c, next) => {
    (c as unknown as { set(key: string, value: unknown): void }).set('adminAuth', {
      adminId: 'admin-1',
      userId: 'admin-1',
    });
    await next();
  });
  hono.delete('/users/:id', adminUserDeleteHandler);
  hono.post('/users/:id/anonymize', adminUserAnonymizeHandler);
  return hono;
}

/** The PII adapter the handler reaches through its route: unavailable while `state.piiDown`. */
function handlerPii() {
  const down = () => {
    throw new Error('pii_database_unavailable');
  };
  const adapter = fixture.pii.adapter;
  return Object.assign(Object.create(adapter) as object, {
    query: (...args: Parameters<typeof adapter.query>) =>
      state.piiDown ? down() : adapter.query(...args),
    queryOne: (...args: Parameters<typeof adapter.queryOne>) =>
      state.piiDown ? down() : adapter.queryOne(...args),
    execute: (...args: Parameters<typeof adapter.execute>) =>
      state.piiDown ? down() : adapter.execute(...args),
    batch: (...args: Parameters<typeof adapter.batch>) =>
      state.piiDown ? down() : adapter.batch(...args),
  });
}

function env(): Env {
  return { TDB_CORE: fixture.core.adapter, TDB_PII: handlerPii() } as unknown as Env;
}

const del = (userId = 'user-a') =>
  app().fetch(
    new Request(`https://admin.example.com/users/${userId}`, { method: 'DELETE' }),
    env()
  );
const anonymize = (userId = 'user-a') =>
  app().fetch(
    new Request(`https://admin.example.com/users/${userId}/anonymize`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reason_code: 'user_request', confirm: true }),
    }),
    env()
  );

function account(userId = 'user-a') {
  return fixture.core.db
    .prepare(
      'SELECT lifecycle_state, metadata_json FROM identity_accounts WHERE tenant_id = ? AND user_id = ?'
    )
    .get(TENANT, userId) as { lifecycle_state: string; metadata_json: string | null };
}

async function userIdHash(userId: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(userId + TENANT));
  return [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

beforeEach(async () => {
  state.onResolve = null;
  state.purposes = [];
  state.routes = null;
  state.deletionInputs = [];
  state.adminAudits = [];
  state.auditFails = false;
  state.failedAuditAttempts = 0;
  state.piiDown = false;
  state.enqueued = [];
  fixture = deletionFixture();
  harness.fixture = fixture;
  harness.portOverrides = {};
  harness.directoryCompletes = false;
  clock = fixture.now.ms;
  vi.spyOn(Date, 'now').mockImplementation(() => clock);
  await fixture.seedAccount('user-a');
  fixture.seedPersonalData('user-a');
  // The projection reads the address through the account's email contact (its value in PII).
  fixture.core.db
    .prepare(
      `INSERT INTO contact_points (id, tenant_id, subject_id, account_id, contact_type,
         value_storage_ref, is_primary, created_at, updated_at)
       VALUES ('contact-a', ?, 'subject:user-a', 'account:user-a', 'email', ?, 1, 1, 1)`
    )
    .run(TENANT, `canonical-sensitive://${TENANT}/user-a/email`);
});

afterEach(() => {
  vi.restoreAllMocks();
  fixture.close();
});

describe('DELETE /api/admin/users/:id (routed) over the deletion runner', () => {
  it('answers 200 for a completed deletion, resolved for a deletion and run from the request', async () => {
    harness.directoryCompletes = true;
    const response = await del();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toEqual({
      success: true,
      message: 'User deleted successfully',
    });
    expect(state.purposes).toEqual(['account_delete']);
    expect(state.deletionInputs).toEqual([
      containing({
        tenantId: TENANT,
        userId: 'user-a',
        kind: 'delete',
        source: 'admin_user_delete',
        // The address the projection still held: its keyed fingerprint goes to the tombstone.
        email: 'a@example.com',
        newRequest: true,
        requestedAtMs: fixture.now.ms,
        logoutTrigger: { action: 'user.deleted', actorId: 'admin-1' },
      }),
    ]);
    expect(account().lifecycle_state).toBe('deleted');
    const tombstone = fixture.pii.db
      .prepare(
        `SELECT email_blind_index, deleted_at, retention_until FROM pii_erasure_tombstones
          WHERE tenant_id = ? AND user_id = ? AND erasure_kind = 'tombstone'`
      )
      .get(TENANT, 'user-a') as {
      email_blind_index: string;
      deleted_at: number;
      retention_until: number;
    };
    expect(tombstone.email_blind_index).toBe('index:a@example.com');
    expect(tombstone.retention_until - tombstone.deleted_at).toBe(30 * 24 * 60 * 60 * 1000);
    // One admin record: the acceptance's lifecycle outcome, naming the request's actor and the
    // deletion. The handler writes only the user's history entry (no second admin record).
    expect(state.adminAudits).toEqual([
      containing({
        adminRecordCoCommitted: true,
        action: 'user.deleted',
        resourceId: 'user-a',
        endUser: { userId: 'user-a' },
        metadata: containing({ deletion_status: 'completed' }),
      }),
    ]);
    const records = [...fixture.auditStore.records.values()];
    const outcomes = records.filter((row) => row.id?.startsWith('account-lifecycle-outcome:'));
    expect(outcomes.map((row) => [row.action, row.inline_metadata?.admin_actor_id])).toEqual([
      ['user.deleted', 'system:test-admin'],
      ['user.deleted.finalized', 'system:account-deletion-recovery'],
    ]);
    expect(outcomes[0].metadata).toEqual(
      containing({
        deletion_kind: 'delete',
        source: 'admin_user_delete',
        deletion_id: matching(/^account-delete:[0-9a-f]{32}$/),
        registration_state: 'registered',
      })
    );
    // The finalize keeps its intent and outcome (the protocol), under its own action.
    expect(records.map((row) => row.action).sort()).toEqual([
      'user.deleted',
      'user.deleted.finalized',
      'user.deleted.finalized.requested',
      'user.deleted.requested',
    ]);
  });

  it('writes its own admin record for a request that only adopted an accepted deletion', async () => {
    harness.portOverrides = {
      eraseIdentifierValues: async () => {
        throw new Error('identifier_store_down');
      },
    };
    expect((await del()).status).toBe(202);
    harness.portOverrides = {};
    state.adminAudits = [];
    clock += 1_000;
    // The retry adopts the deletion: no acceptance of its own, so its admin record is written.
    expect((await del()).status).toBe(202);
    expect(state.adminAudits).toEqual([
      containing({
        action: 'user.deleted',
        resourceId: 'user-a',
        metadata: containing({ deletion_status: 'accepted' }),
      }),
    ]);
    expect(state.adminAudits[0]).not.toHaveProperty('adminRecordCoCommitted');
  });

  it('writes its own admin record when the acceptance outcome did not land', async () => {
    const store = fixture.auditStore;
    harness.portOverrides = {
      auditStore: {
        exists: (id) => store.exists(id),
        pendingIntents: (input) => store.pendingIntents(input),
        async commit(row) {
          // The acceptance's outcome fails to commit (left for reconciliation).
          if (row.action === 'user.deleted' && row.id?.startsWith('account-lifecycle-outcome:'))
            throw new Error('admin_audit_unavailable');
          await store.commit(row);
        },
      },
    };
    expect((await del()).status).toBe(202);
    expect(state.adminAudits).toEqual([
      containing({ action: 'user.deleted', resourceId: 'user-a' }),
    ]);
    expect(state.adminAudits[0]).not.toHaveProperty('adminRecordCoCommitted');
  });

  it('writes its own admin record when the store kept an earlier record under the outcome ID', async () => {
    const store = fixture.auditStore;
    harness.portOverrides = {
      auditStore: {
        exists: (id) => store.exists(id),
        pendingIntents: (input) => store.pendingIntents(input),
        async commit(row) {
          if (row.action !== 'user.deleted' || !row.id?.startsWith('account-lifecycle-outcome:'))
            return store.commit(row);
          // A reconciler's outcome already holds the ID (under the intent's own action, by the
          // system, without the operation): its receipt is recovered (D1), this row's content is
          // not stored.
          await store.commit({
            ...row,
            admin_user_id: 'system',
            metadata: { intent_id: row.metadata?.intent_id, reconciled: true },
          });
          return { stored: 'existing' };
        },
      },
    };
    expect((await del()).status).toBe(202);
    expect(state.adminAudits).toEqual([
      containing({ action: 'user.deleted', resourceId: 'user-a' }),
    ]);
    expect(state.adminAudits[0]).not.toHaveProperty('adminRecordCoCommitted');
  });

  it('answers 202 with the deletion id for a deletion accepted and finishing later', async () => {
    const response = await del();
    expect(response.status).toBe(202);
    const body = await response.json<{ status: string; deletion_id: string }>();
    expect(body).toEqual({
      status: 'accepted',
      deletion_id: matching(/^account-delete:[0-9a-f]{32}$/),
    });
    const schemas = adminOpenApiSchemas();
    expect(shapeErrors(schemas, schemas.AdminAccountDeletionAccepted, body)).toEqual([]);
  });

  it('converges a failure after acceptance to 202 (the account holds the deletion)', async () => {
    harness.portOverrides = {
      eraseIdentifierValues: async () => {
        throw new Error('identifier_store_down');
      },
    };
    const response = await del();
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ status: 'accepted' });
    expect(account().lifecycle_state).toBe('deleting');
  });

  it('answers 409 lifecycle_conflict when a suspension commits during route resolution', async () => {
    const entry = clock;
    // A later request (a suspension) commits while the route is being resolved; the delete was
    // received before it, so it is superseded.
    state.onResolve = () => {
      clock = entry + 2;
      fixture.core.db
        .prepare(
          `UPDATE identity_accounts SET lifecycle_state = 'suspended', metadata_json = ?
            WHERE tenant_id = ? AND user_id = ?`
        )
        .run(
          JSON.stringify({
            lifecycle_version_ms: entry + 1,
            lifecycle_operation_id: 'suspend-1',
            lifecycle_requested_at_ms: entry + 1,
          }),
          TENANT,
          'user-a'
        );
    };
    const response = await del();
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'lifecycle_conflict' });
    expect(state.deletionInputs[0]).toEqual(containing({ requestedAtMs: entry }));
    expect(account().lifecycle_state).toBe('suspended');
  });

  it('answers 409 legal_hold_active for a held account, nothing deleted', async () => {
    fixture.core.db
      .prepare(
        `UPDATE identity_accounts SET legal_hold_state = 'active', legal_hold_active = 1,
            active_legal_hold_id = 'hold-1' WHERE tenant_id = ? AND user_id = ?`
      )
      .run(TENANT, 'user-a');
    const response = await del();
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'legal_hold_active' });
    expect(account().lifecycle_state).toBe('active');
    expect(state.adminAudits).toEqual([]);
  });

  it('answers 409 account_deletion_in_progress while an anonymization is under way', async () => {
    harness.portOverrides = {
      eraseIdentifierValues: async () => {
        throw new Error('identifier_store_down');
      },
    };
    expect((await anonymize()).status).toBe(202);
    harness.portOverrides = {};
    const response = await del();
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({
      error: 'account_deletion_in_progress',
    });
  });

  it('answers 404 when no account resolves', async () => {
    state.routes = [];
    const response = await del('user-gone');
    expect(response.status).toBe(404);
    expect(state.deletionInputs).toEqual([]);
  });
});

describe('POST /api/admin/users/:id/anonymize (routed) over the deletion runner', () => {
  it('answers 200 with the hash and the tombstone, the account anonymized (passkeys, sessions)', async () => {
    harness.directoryCompletes = true;
    const response = await anonymize();
    expect(response.status).toBe(200);
    const hash = await userIdHash('user-a');
    const body = await response.json<Record<string, unknown>>();
    expect(body).toEqual(
      containing({
        success: true,
        user_id_hash: hash,
        tombstone_id: 'user-a',
        reason_code: 'user_request',
      })
    );
    expect(Date.parse(body.retention_until as string) - Date.parse(body.deleted_at as string)).toBe(
      30 * 24 * 60 * 60 * 1000
    );
    expect(state.purposes).toEqual(['account_delete']);
    expect(state.deletionInputs).toEqual([
      containing({
        kind: 'anonymize',
        source: 'admin_user_anonymize',
        email: 'a@example.com',
        requestedAtMs: fixture.now.ms,
        newRequest: true,
        tombstone: containing({
          reason: 'user_request',
          metadata: containing({ user_id_hash: hash }),
        }),
        // The logout names the user by the hash only.
        logoutTrigger: { action: 'user.anonymized', actorId: 'admin-1', auditUserId: hash },
      }),
    ]);
    expect(account().lifecycle_state).toBe('deleted');
    const count = (sql: string) =>
      (fixture.core.db.prepare(sql).get(TENANT, 'user-a') as { n: number }).n;
    expect(count('SELECT COUNT(*) AS n FROM passkeys WHERE tenant_id = ? AND user_id = ?')).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM sessions WHERE tenant_id = ? AND user_id = ?')).toBe(0);
    // The acceptance's lifecycle outcome is the request's one admin record, with its reason and
    // the hash: the handler writes no second one.
    expect(state.adminAudits).toEqual([]);
    const outcomes = [...fixture.auditStore.records.values()].filter((row) =>
      row.id?.startsWith('account-lifecycle-outcome:')
    );
    expect(outcomes.map((row) => row.action)).toEqual([
      'user.anonymized',
      'user.anonymized.finalized',
    ]);
    expect(outcomes[0].metadata).toEqual(
      containing({ deletion_kind: 'anonymize', reason_code: 'user_request', user_id_hash: hash })
    );
  });

  it('answers 202 with the deletion id and the hash for an accepted anonymization', async () => {
    const response = await anonymize();
    expect(response.status).toBe(202);
    const body = await response.json();
    expect(body).toEqual({
      status: 'accepted',
      deletion_id: matching(/^account-delete:[0-9a-f]{32}$/),
      user_id_hash: await userIdHash('user-a'),
    });
    const schemas = adminOpenApiSchemas();
    expect(shapeErrors(schemas, schemas.AdminAccountDeletionAccepted, body)).toEqual([]);
  });

  it('answers 409 account_not_deletable for an account the runner cannot delete (suspended)', async () => {
    fixture.core.db
      .prepare(
        `UPDATE identity_accounts SET lifecycle_state = 'suspended' WHERE tenant_id = ? AND user_id = ?`
      )
      .run(TENANT, 'user-a');
    const response = await anonymize();
    expect(response.status).toBe(409);
    await expect(response.json()).resolves.toMatchObject({ error: 'account_not_deletable' });
    expect(account().lifecycle_state).toBe('suspended');
  });
});

describe('work after the deletion was taken never answers 500 (it stays 200/202)', () => {
  /** The run stops after acceptance (the identifier store fails): the deletion is accepted. */
  const stopAfterAcceptance = (then?: () => void) => {
    harness.portOverrides = {
      eraseIdentifierValues: async () => {
        then?.();
        throw new Error('identifier_store_down');
      },
    };
  };

  it('anonymize: the PII database down after acceptance still answers 202', async () => {
    stopAfterAcceptance(() => {
      state.piiDown = true;
    });
    const response = await anonymize();
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({
      status: 'accepted',
      user_id_hash: await userIdHash('user-a'),
    });
    expect(account().lifecycle_state).toBe('deleting');
    // The acceptance's record stands for the request; the handler adds none.
    expect(state.adminAudits).toEqual([]);
  });

  it('anonymize: a request that only adopted an accepted anonymization gets its own record', async () => {
    stopAfterAcceptance(() => {
      state.piiDown = true;
    });
    expect((await anonymize()).status).toBe(202);
    harness.portOverrides = {};
    stopAfterAcceptance();
    state.piiDown = false;
    clock += 1_000;
    expect((await anonymize()).status).toBe(202);
    // Dates of now + the retention when the tombstone is unreadable (still written then).
    expect(state.adminAudits).toEqual([
      containing({
        action: 'user.anonymized',
        resourceId: await userIdHash('user-a'),
        metadata: containing({ deletion_status: 'accepted' }),
      }),
    ]);
  });

  it('anonymize: a failed admin audit after a completed deletion still answers 200', async () => {
    // The first request is accepted and stops; the second adopts it, so it owes its own admin
    // record (the acceptance's names the first request), and that write fails.
    stopAfterAcceptance();
    expect((await anonymize()).status).toBe(202);
    expect(state.failedAuditAttempts).toBe(0);
    harness.portOverrides = {};
    harness.directoryCompletes = true;
    state.auditFails = true;
    clock += 1_000;
    const response = await anonymize();
    expect(response.status).toBe(200);
    expect(state.failedAuditAttempts).toBe(1);
    expect(account().lifecycle_state).toBe('deleted');
  });

  it('delete: a failed admin audit after acceptance still answers 202', async () => {
    state.auditFails = true;
    const response = await del();
    expect(state.failedAuditAttempts).toBe(1);
    expect(response.status).toBe(202);
    await expect(response.json()).resolves.toMatchObject({ status: 'accepted' });
    // Finalized; the Lookup removal is the directory worker's.
    expect(account().lifecycle_state).toBe('deleted');
  });

  it('delete: a failure BEFORE acceptance still fails closed (500), nothing deleted', async () => {
    harness.portOverrides = {
      readKeys: async () => {
        throw new Error('lookup_keys_unavailable');
      },
    };
    const response = await del();
    expect(response.status).toBe(500);
    expect(account().lifecycle_state).toBe('active');
    expect(state.adminAudits).toEqual([]);
  });
});

describe('the refusal codes (spec §7)', () => {
  it.each([
    ['superseded', 'lifecycle_conflict'],
    ['held', 'legal_hold_active'],
    ['creation_in_flight', 'account_creation_in_progress'],
    ['deletion_in_progress', 'account_deletion_in_progress'],
    ['not_deletable', 'account_not_deletable'],
  ] as const)('maps %s to 409 %s, and a taken deletion to none', async (outcome, error) => {
    const c = { json: (body: unknown, status: number) => ({ body, status }) };
    expect(accountDeletionRefusalResponse(c as never, { outcome, deletionId: 'x' })).toEqual({
      body: containing({ error }),
      status: 409,
    });
    for (const taken of ['completed', 'accepted'] as const)
      expect(accountDeletionRefusalResponse(c as never, { outcome: taken, deletionId: 'x' })).toBe(
        null
      );
  });
});

describe('the logout of the sessions a deletion ends (env ports)', () => {
  const ports = (logoutTrigger?: Record<string, string>) =>
    accountDeletionPortsFromEnv({} as Env, {
      tenantId: TENANT,
      userId: 'user-a',
      stores: {
        core: fixture.core.adapter,
        pii: fixture.pii.adapter,
        admin: fixture.admin.adapter,
        metadata: fixture.metadata.adapter,
      },
      source: 'admin_user_anonymize',
      ...(logoutTrigger ? { logoutTrigger: logoutTrigger as never } : {}),
    });

  it("names the caller's actor and action (and the anonymized user's hash)", async () => {
    await ports({
      action: 'user.anonymized',
      actorId: 'admin-1',
      auditUserId: 'hash-1',
    }).sessionsEnded({ sessionIds: ['session-1'], operationId: 'account-delete:op' });
    expect(state.enqueued).toEqual([
      {
        tenantId: TENANT,
        sessions: [containing({ userId: 'user-a', sessionId: 'session-1' })],
        trigger: {
          action: 'user.anonymized',
          actorId: 'admin-1',
          auditUserId: 'hash-1',
          operationId: 'account-delete:op',
        },
      },
    ]);
  });

  it('names the system source when no caller is given (recovery, restore)', async () => {
    await ports().sessionsEnded({ sessionIds: ['session-1'], operationId: 'op-2' });
    expect(state.enqueued[0]).toEqual(
      containing({
        trigger: {
          action: 'user.deleted',
          actorId: 'system:admin_user_anonymize',
          operationId: 'op-2',
        },
      })
    );
    expect(systemLifecycleAuditActor('x')).toBeDefined();
  });
});
