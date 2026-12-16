/**
 * The clean-up of unfinished sign-ups (registration-pending-cleanup.ts), over a real Core store
 * with the migrations applied: an expired mark's account checked again, then deleted by the shared
 * deletion runner (no address fingerprint, system audit without PII), kept when proven, postponed
 * when held, unpublished or failed, and bounded by the tenant's switch and per-run limits. The
 * runner's result is taken as spec S6 PR 2a §7 says: completed → audit and mark dropped; accepted →
 * mark kept; superseded or a creation in flight → postponed; held → postponed (24 h); another
 * deletion under way or not deletable → mark dropped.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, Env, Logger } from '@authrim/ar-lib-core';
import { openCoreStore } from './helpers/core-schema-sqlite';

const mocks = vi.hoisted(() => ({
  deleteAccount: vi.fn(),
  find: vi.fn(),
  createAuditLog: vi.fn(async () => undefined),
  settings: {},
  kv: new Map<string, string>(),
}));

vi.mock('../account-deletion', () => ({ deleteAccount: mocks.deleteAccount }));
vi.mock('../cross-shard-account-list', () => ({
  CrossShardAccountExactSearchService: class {
    find = mocks.find;
  },
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    createAuditLog: mocks.createAuditLog,
    // The route's PII binding is the test's adapter itself.
    isDatabaseSource: (source: unknown) => source !== undefined && source !== null,
    ensureDatabaseAdapter: (source: unknown) => source,
    resolveEffectiveSettings: vi.fn(async () => ({
      'account-lifecycle.registration.cleanup_enabled': true,
      'account-lifecycle.registration.cleanup_max_per_run': 20,
      'account-lifecycle.registration.cleanup_time_budget_seconds': 5,
      ...mocks.settings,
    })),
  };
});

const { processRegistrationPendingCleanup } = await import('../registration-pending-cleanup');

const TENANT = 'tenant-a';
const NOW = 2_000_000_000_000;
const result = (outcome: string) => ({
  outcome,
  deletionId: 'account-delete:x',
  retentionDays: 30,
});
const COMPLETED = result('completed');
const NOW_SECONDS = NOW / 1000;
const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger;

function store() {
  return openCoreStore(TENANT);
}

let core: ReturnType<typeof store>;
const piiQueryOne = vi.fn(async (_sql: string, _params?: unknown[]): Promise<unknown> => null);
const pii = { queryOne: piiQueryOne } as unknown as DatabaseAdapter;
const env = {
  TDB_PII_1: pii,
  AUTHRIM_CONFIG: {
    get: async (key: string) => mocks.kv.get(key) ?? null,
    put: async (key: string, value: string) => {
      mocks.kv.set(key, value);
    },
  },
} as unknown as Env;

function account(
  userId: string,
  options: { publication?: string; lifecycle?: string; metadata?: object } = {}
) {
  core.db
    .prepare(
      `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, display_label,
         primary_account_id, created_at, updated_at)
       VALUES (?, ?, 'person', 'active', NULL, ?, 1, 1)`
    )
    .run(`subject:${userId}`, TENANT, `account:${userId}`);
  core.db
    .prepare(
      `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
         primary_subject_id, display_label, metadata_json, created_at, updated_at,
         directory_publication_state, registration_state)
       VALUES (?, ?, 'user', ?, ?, ?, NULL, ?, 1, 1, ?, 'registered')`
    )
    .run(
      `account:${userId}`,
      TENANT,
      options.lifecycle ?? 'active',
      userId,
      `subject:${userId}`,
      JSON.stringify(options.metadata ?? {}),
      options.publication ?? 'active'
    );
}

function mark(
  userId: string,
  expiresAt = NOW_SECONDS - 1,
  flow = 'email_code',
  createdAt = expiresAt - 72 * 3600
) {
  core.db
    .prepare(
      `UPDATE identity_accounts
          SET registration_pending_flow = ?,
              registration_pending_created_at = ?,
              registration_pending_expires_at = ?
        WHERE tenant_id = ? AND user_id = ?`
    )
    .run(flow, createdAt, expiresAt, TENANT, userId);
}

function marks() {
  return core.db
    .prepare(
      `SELECT user_id, registration_pending_expires_at AS expires_at
         FROM identity_accounts
        WHERE registration_pending_expires_at IS NOT NULL
        ORDER BY user_id`
    )
    .all() as Array<{ user_id: string; expires_at: number }>;
}

function pendingMark(userId: string) {
  return core.db
    .prepare(
      `SELECT registration_pending_created_at AS created_at,
              registration_pending_expires_at AS expires_at
         FROM identity_accounts WHERE user_id = ?`
    )
    .get(userId);
}

const run = () =>
  processRegistrationPendingCleanup(
    env,
    [{ tenantId: TENANT, adapters: [{ adapter: core.adapter, bindingRef: 'TDB_CORE_1' }] }],
    log,
    () => NOW
  );

beforeEach(() => {
  vi.clearAllMocks();
  mocks.settings = {};
  mocks.kv.clear();
  piiQueryOne.mockImplementation(async () => null);
  core = store();
  mocks.find.mockImplementation(async ({ identifier }: { identifier: string }) => [
    {
      id: `account:${identifier}`,
      legacyUserId: identifier,
      coreBindingRef: 'TDB_CORE_1',
      piiBindingRef: 'TDB_PII_1',
      lifecycleState: 'active',
    },
  ]);
  mocks.deleteAccount.mockResolvedValue(COMPLETED);
});

describe('the clean-up of unfinished sign-ups', () => {
  it('finishes a deletion that failed after the core moved, and writes a lost audit', async () => {
    // A deletion this clean-up began (its mark's created_at 0), stopped after the core moved:
    // resumed through the runner (which adopts it from its stored plan).
    account('user-resume', { lifecycle: 'deleting' });
    mark('user-resume', NOW_SECONDS - 2, 'email_code', 0);
    // Deleted by this clean-up before, its audit lost: the runner finds it complete, the audit is
    // written now; one an administrator deleted keeps its own record.
    account('user-audit', { lifecycle: 'deleted' });
    mark('user-audit', NOW_SECONDS - 100, 'email_code', 0);
    // Deleted (or being deleted) by an administrator: never taken over, never audited here.
    account('user-admin', { lifecycle: 'deleting' });
    mark('user-admin', NOW_SECONDS - 1);

    await expect(run()).resolves.toMatchObject({ deleted: 2, already_deleted: 1 });
    expect(mocks.deleteAccount).toHaveBeenCalledTimes(2);
    expect(
      (mocks.deleteAccount.mock.calls as unknown as Array<[Env, { userId: string }]>)
        .map((call) => call[1].userId)
        .sort()
    ).toEqual(['user-audit', 'user-resume']);
    expect(
      (
        mocks.createAuditLog.mock.calls as unknown as Array<
          [unknown, { resourceId: string; createdAt: number }]
        >
      )
        .map((call) => [call[1].resourceId, call[1].createdAt])
        .sort()
    ).toEqual([
      // Its time is when the deletion was decided, kept in the mark: the same when sent again.
      ['user-audit', (NOW_SECONDS - 100) * 1000],
      ['user-resume', (NOW_SECONDS - 2) * 1000],
    ]);
    expect(marks()).toEqual([]);
  });

  it('keeps the mark when the audit is not written, and counts begun deletions in the limit', async () => {
    account('user-a');
    mark('user-a', NOW_SECONDS - 2);
    account('user-b');
    mark('user-b', NOW_SECONDS - 1);
    mocks.settings = { 'account-lifecycle.registration.cleanup_max_per_run': 1 };
    mocks.createAuditLog.mockRejectedValueOnce(new Error('audit_unavailable'));

    await expect(run()).resolves.toMatchObject({ failed: 1, deleted: 0 });
    // The first deletion began (and failed after): the limit of one is used; the second waits.
    expect(mocks.deleteAccount).toHaveBeenCalledTimes(1);
    expect(marks()).toEqual([
      // This clean-up's deletion now (created_at 0, its decision time kept): retried as it is.
      { user_id: 'user-a', expires_at: NOW_SECONDS },
      { user_id: 'user-b', expires_at: NOW_SECONDS - 1 },
    ]);
  });

  it('keeps the decision time of its own deletion however often it fails', async () => {
    account('user-own');
    mark('user-own', NOW_SECONDS - 50, 'email_code', 0);
    // Begun before (still active): its deletion fails again.
    mocks.deleteAccount.mockRejectedValue(new Error('account_directory_removal_route_missing'));
    await run();
    await run();
    expect(marks()).toEqual([{ user_id: 'user-own', expires_at: NOW_SECONDS - 50 }]);
  });

  it('reaches the rest though its own begun deletions keep failing', async () => {
    for (let i = 0; i < 6; i++) {
      account(`user-own-${i}`);
      mark(`user-own-${i}`, NOW_SECONDS - 100 + i, 'email_code', 0);
    }
    account('user-next');
    mark('user-next', NOW_SECONDS - 1);
    mocks.deleteAccount.mockImplementation(async (_env: Env, input: { userId: string }) => {
      if (input.userId.startsWith('user-own-'))
        throw new Error('account_directory_removal_route_missing');
      return COMPLETED;
    });
    await expect(run()).resolves.toMatchObject({ deleted: 1, failed: 5 });
    expect(marks().map((row) => row.user_id)).not.toContain('user-next');
  });

  it('tries each begun deletion in turn, and gives the other marks theirs under a small limit', async () => {
    for (let i = 0; i < 6; i++) {
      account(`user-own-${i}`);
      mark(`user-own-${i}`, NOW_SECONDS - 100 + i, 'email_code', 0);
    }
    mocks.deleteAccount.mockImplementation(async (_env: Env, input: { userId: string }) => {
      if (input.userId.startsWith('user-own-'))
        throw new Error('account_directory_removal_route_missing');
      return COMPLETED;
    });
    // One shard: the sixth begun deletion still comes round (one further on every other run).
    await run();
    await run();
    await run();
    const tried = new Set(
      (mocks.deleteAccount.mock.calls as unknown as Array<[Env, { userId: string }]>).map(
        (call) => call[1].userId
      )
    );
    expect(tried.has('user-own-5')).toBe(true);

    // A limit of one: the other marks still get their turn.
    account('user-next');
    mark('user-next', NOW_SECONDS - 1);
    mocks.settings = { 'account-lifecycle.registration.cleanup_max_per_run': 1 };
    await run();
    await run();
    expect(marks().map((row) => row.user_id)).not.toContain('user-next');
  });

  it('gives each kind its turn on each shard of a tenant under a small limit', async () => {
    const second = store();
    account('user-own-a');
    mark('user-own-a', NOW_SECONDS - 100, 'email_code', 0);
    account('user-next-a');
    mark('user-next-a', NOW_SECONDS - 1);
    second.db
      .prepare(
        `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, display_label,
           primary_account_id, created_at, updated_at)
         VALUES ('subject:user-own-b', ?, 'person', 'active', NULL, 'account:user-own-b', 1, 1)`
      )
      .run(TENANT);
    second.db
      .prepare(
        `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state, user_id,
           primary_subject_id, display_label, metadata_json, created_at, updated_at,
           directory_publication_state, registration_state)
         VALUES ('account:user-own-b', ?, 'user', 'active', 'user-own-b', 'subject:user-own-b',
           NULL, '{}', 1, 1, 'active', 'registered')`
      )
      .run(TENANT);
    second.db
      .prepare(
        `UPDATE identity_accounts
            SET registration_pending_flow = 'email_code',
                registration_pending_created_at = 0,
                registration_pending_expires_at = ?
          WHERE tenant_id = ? AND user_id = 'user-own-b'`
      )
      .run(NOW_SECONDS - 100, TENANT);
    mocks.find.mockImplementation(async ({ identifier }: { identifier: string }) => [
      {
        id: `account:${identifier}`,
        legacyUserId: identifier,
        coreBindingRef: identifier === 'user-own-b' ? 'TDB_CORE_2' : 'TDB_CORE_1',
        piiBindingRef: 'TDB_PII_1',
        lifecycleState: 'active',
      },
    ]);
    mocks.deleteAccount.mockImplementation(async (_env: Env, input: { userId: string }) => {
      if (input.userId.startsWith('user-own-'))
        throw new Error('account_directory_removal_route_missing');
      return COMPLETED;
    });
    mocks.settings = { 'account-lifecycle.registration.cleanup_max_per_run': 1 };
    const twoShards = () =>
      processRegistrationPendingCleanup(
        env,
        [
          {
            tenantId: TENANT,
            adapters: [
              { adapter: core.adapter, bindingRef: 'TDB_CORE_1' },
              { adapter: second.adapter, bindingRef: 'TDB_CORE_2' },
            ],
          },
        ],
        log,
        () => NOW
      );
    for (let i = 0; i < 4; i++) await twoShards();
    expect(marks().map((row) => row.user_id)).not.toContain('user-next-a');
  });

  it('tries every begun deletion of two shards in turn under a limit of one', async () => {
    const second = store();
    const seed = (target: ReturnType<typeof store>, userId: string, expiresAt: number) => {
      target.db
        .prepare(
          `INSERT INTO identity_subjects (id, tenant_id, subject_type, lifecycle_state, display_label,
             primary_account_id, created_at, updated_at)
           VALUES (?, ?, 'person', 'active', NULL, ?, 1, 1)`
        )
        .run(`subject:${userId}`, TENANT, `account:${userId}`);
      target.db
        .prepare(
          `INSERT INTO identity_accounts (id, tenant_id, account_type, lifecycle_state,
             user_id, primary_subject_id, display_label, metadata_json, created_at,
             updated_at, directory_publication_state, registration_state)
           VALUES (?, ?, 'user', 'active', ?, ?, NULL, '{}', 1, 1, 'active', 'registered')`
        )
        .run(`account:${userId}`, TENANT, userId, `subject:${userId}`);
      target.db
        .prepare(
          `UPDATE identity_accounts
              SET registration_pending_flow = 'email_code',
                  registration_pending_created_at = 0,
                  registration_pending_expires_at = ?
            WHERE tenant_id = ? AND user_id = ?`
        )
        .run(expiresAt, TENANT, userId);
    };
    for (let i = 0; i < 6; i++) {
      seed(core, `user-a-${i}`, NOW_SECONDS - 100 + i);
      seed(second, `user-b-${i}`, NOW_SECONDS - 100 + i);
    }
    mocks.find.mockImplementation(async ({ identifier }: { identifier: string }) => [
      {
        id: `account:${identifier}`,
        legacyUserId: identifier,
        coreBindingRef: identifier.startsWith('user-b-') ? 'TDB_CORE_2' : 'TDB_CORE_1',
        piiBindingRef: 'TDB_PII_1',
        lifecycleState: 'active',
      },
    ]);
    mocks.deleteAccount.mockRejectedValue(new Error('account_directory_removal_route_missing'));
    mocks.settings = { 'account-lifecycle.registration.cleanup_max_per_run': 1 };
    for (let i = 0; i < 2 * 2 * 6; i++) {
      await processRegistrationPendingCleanup(
        env,
        [
          {
            tenantId: TENANT,
            adapters: [
              { adapter: core.adapter, bindingRef: 'TDB_CORE_1' },
              { adapter: second.adapter, bindingRef: 'TDB_CORE_2' },
            ],
          },
        ],
        log,
        () => NOW
      );
    }
    const tried = new Set(
      (mocks.deleteAccount.mock.calls as unknown as Array<[Env, { userId: string }]>).map(
        (call) => call[1].userId
      )
    );
    expect(tried.size).toBe(12);
  });

  it('leaves a mark another run made its own since it was read', async () => {
    account('user-raced', { lifecycle: 'deleting' });
    mark('user-raced');
    // Another run begins the deletion between this run's read of the marks and its decision.
    const raced = {
      ...core.adapter,
      query: async (sql: string, params?: unknown[]) => {
        const rows = await core.adapter.query(sql, params);
        core.db
          .prepare(
            `UPDATE identity_accounts
                SET registration_pending_created_at = 0,
                    registration_pending_expires_at = ?
              WHERE user_id = 'user-raced'`
          )
          .run(NOW_SECONDS);
        return rows;
      },
    } as DatabaseAdapter;
    await processRegistrationPendingCleanup(
      env,
      [{ tenantId: TENANT, adapters: [{ adapter: raced, bindingRef: 'TDB_CORE_1' }] }],
      log,
      () => NOW
    );
    expect(marks()).toEqual([{ user_id: 'user-raced', expires_at: NOW_SECONDS }]);
  });

  it('counts a hold placed after the first check as held', async () => {
    account('user-held');
    mark('user-held');
    mocks.deleteAccount.mockResolvedValueOnce(result('held'));
    await expect(run()).resolves.toMatchObject({ held: 1, failed: 0 });
    expect(marks()).toEqual([{ user_id: 'user-held', expires_at: NOW_SECONDS + 24 * 3600 }]);
  });

  it('deletes an expired unproven account, without its address, and audits the system', async () => {
    account('user-a');
    mark('user-a');
    // Not yet expired: untouched.
    account('user-b');
    mark('user-b', NOW_SECONDS + 60);

    await expect(run()).resolves.toMatchObject({ deleted: 1 });

    expect(mocks.deleteAccount).toHaveBeenCalledTimes(1);
    expect(mocks.deleteAccount).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        tenantId: TENANT,
        userId: 'user-a',
        core: core.adapter,
        pii,
        kind: 'delete',
        source: 'registration_cleanup',
        email: null,
        tombstone: {
          deletedBy: 'system',
          reason: 'registration_abandoned',
          metadata: { source: 'registration_cleanup', flow: 'email_code' },
        },
        actor: expect.objectContaining({ admin_user_id: 'system' }) as unknown,
        requestedAtMs: NOW,
      })
    );
    // Not a new request of its own: a later administrator's request is never superseded by it.
    expect(mocks.deleteAccount.mock.calls[0][1]).not.toHaveProperty('newRequest');
    expect(marks().map((row) => row.user_id)).toEqual(['user-b']);
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      env,
      expect.objectContaining({
        tenantId: TENANT,
        userId: 'system',
        action: 'user.deleted',
        resourceId: 'user-a',
        metadata: JSON.stringify({
          actor: 'system',
          reason: 'registration_abandoned',
          flow: 'email_code',
        }),
      })
    );
  });

  it('keeps an account proven since, and drops only its mark', async () => {
    account('user-login', { metadata: { last_login_at: 1_700_000_000 } });
    mark('user-login', NOW_SECONDS - 2, 'passkey');
    account('user-passkey');
    mark('user-passkey', NOW_SECONDS - 1, 'passkey');
    core.db
      .prepare(
        `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, rp_id, public_key, counter,
           created_at)
         VALUES ('pk-1', ?, 'user-passkey', 'cred-1', 'login.example.com', 'key', 0, 1)`
      )
      .run(TENANT);
    account('user-link');
    mark('user-link');
    piiQueryOne.mockImplementation(async (sql: string, params?: unknown[]) =>
      sql.includes('linked_identities') && params?.[1] === 'user-link' ? { found: 1 } : null
    );

    await expect(run()).resolves.toMatchObject({ completed: 3, deleted: 0 });
    expect(mocks.deleteAccount).not.toHaveBeenCalled();
    expect(marks()).toEqual([]);
  });

  it('does not take a passkey or its sign-in as proof of a sign-up waiting for its address', async () => {
    // A passkey sign-up whose Flow checks the address first: its mark waits for the address.
    account('user-waiting', { metadata: { last_login_at: 1_700_000_000 } });
    mark('user-waiting', NOW_SECONDS - 1, 'email_code');
    core.db
      .prepare(
        `INSERT INTO passkeys (id, tenant_id, user_id, credential_id, rp_id, public_key, counter,
           created_at)
         VALUES ('pk-2', ?, 'user-waiting', 'cred-2', 'login.example.com', 'key', 0, 1)`
      )
      .run(TENANT);

    await expect(run()).resolves.toMatchObject({ completed: 0, deleted: 1 });
    expect(mocks.deleteAccount).toHaveBeenCalledTimes(1);
  });

  it('postpones a held, unpublished or failed account, counted by reason', async () => {
    account('user-held');
    mark('user-held', NOW_SECONDS - 3);
    account('user-pending', { publication: 'pending' });
    mark('user-pending', NOW_SECONDS - 2);
    account('user-fail');
    mark('user-fail', NOW_SECONDS - 1);
    mocks.deleteAccount.mockImplementation(async (_env: Env, input: { userId: string }) => {
      if (input.userId === 'user-held') return result('held');
      throw new Error('account_directory_removal_route_missing');
    });

    await expect(run()).resolves.toMatchObject({
      held: 1,
      route_unpublished: 1,
      failed: 1,
      deleted: 0,
    });
    expect(marks()).toEqual([
      // Begun and failed: kept as this clean-up's (its decision time), retried next run.
      { user_id: 'user-fail', expires_at: NOW_SECONDS },
      { user_id: 'user-held', expires_at: NOW_SECONDS + 24 * 3600 },
      { user_id: 'user-pending', expires_at: NOW_SECONDS + 24 * 3600 },
    ]);
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
    // The unpublished account is never handed to the deletion.
    expect(mocks.deleteAccount).toHaveBeenCalledTimes(2);
  });

  it('drops the mark of an account gone, deleted, or not a registered person', async () => {
    account('user-guest');
    core.db
      .prepare(
        "UPDATE identity_accounts SET registration_state = 'guest' WHERE user_id = 'user-guest'"
      )
      .run();
    mark('user-guest');
    account('user-deleted', { lifecycle: 'deleted' });
    mark('user-deleted');
    await expect(run()).resolves.toMatchObject({ not_registered: 1, already_deleted: 1 });
    expect(mocks.deleteAccount).not.toHaveBeenCalled();
    expect(marks()).toEqual([]);
  });

  it('does nothing for a tenant that turned it off, and stops at its per-run limit', async () => {
    account('user-a');
    mark('user-a', NOW_SECONDS - 2);
    account('user-b');
    mark('user-b', NOW_SECONDS - 1);
    mocks.settings = { 'account-lifecycle.registration.cleanup_enabled': false };
    await expect(run()).resolves.toMatchObject({ skippedTenants: 1, deleted: 0 });
    expect(marks()).toHaveLength(2);

    mocks.settings = { 'account-lifecycle.registration.cleanup_max_per_run': 1 };
    await expect(run()).resolves.toMatchObject({ deleted: 1 });
    expect(marks().map((row) => row.user_id)).toEqual(['user-b']);
  });
  it('keeps the mark of an accepted deletion as its own, and audits it once it completes', async () => {
    account('user-a');
    mark('user-a', NOW_SECONDS - 5);
    mocks.deleteAccount.mockResolvedValueOnce(result('accepted'));
    await expect(run()).resolves.toMatchObject({ deletion_accepted: 1, deleted: 0 });
    // This clean-up's now (created_at 0, its decision time kept); no audit yet.
    expect(pendingMark('user-a')).toEqual({ created_at: 0, expires_at: NOW_SECONDS });
    expect(mocks.createAuditLog).not.toHaveBeenCalled();
    // The runner moved it to deleting; the next run resumes it and the runner completes it.
    core.db
      .prepare("UPDATE identity_accounts SET lifecycle_state = 'deleting' WHERE user_id = 'user-a'")
      .run();
    await expect(run()).resolves.toMatchObject({ deleted: 1 });
    expect(mocks.createAuditLog).toHaveBeenCalledTimes(1);
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ resourceId: 'user-a', createdAt: NOW_SECONDS * 1000 })
    );
    expect(marks()).toEqual([]);
  });

  it.each(['superseded', 'creation_in_flight'])(
    'postpones a deletion the runner refused for now (%s)',
    async (outcome) => {
      account('user-a');
      mark('user-a', NOW_SECONDS - 5);
      mocks.deleteAccount.mockResolvedValueOnce(result(outcome));
      await expect(run()).resolves.toMatchObject({ deletion_postponed: 1, deleted: 0 });
      // No longer this clean-up's: moved later (24 h).
      expect(pendingMark('user-a')).toEqual({
        created_at: NOW_SECONDS,
        expires_at: NOW_SECONDS + 24 * 3600,
      });
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    }
  );

  it.each(['deletion_in_progress', 'not_deletable'])(
    'drops the mark of a deletion the runner refused for good (%s)',
    async (outcome) => {
      account('user-a');
      mark('user-a', NOW_SECONDS - 5);
      mocks.deleteAccount.mockResolvedValueOnce(result(outcome));
      await expect(run()).resolves.toMatchObject({ deletion_skipped: 1, deleted: 0 });
      expect(marks()).toEqual([]);
      expect(mocks.createAuditLog).not.toHaveBeenCalled();
    }
  );

  it('takes its own deletion an earlier saga finished as completed (not deletable any more)', async () => {
    account('user-old', { lifecycle: 'deleted' });
    mark('user-old', NOW_SECONDS - 7, 'email_code', 0);
    mocks.deleteAccount.mockResolvedValueOnce(result('not_deletable'));
    await expect(run()).resolves.toMatchObject({ deleted: 1 });
    expect(mocks.createAuditLog).toHaveBeenCalledWith(
      env,
      expect.objectContaining({ resourceId: 'user-old', createdAt: (NOW_SECONDS - 7) * 1000 })
    );
    expect(marks()).toEqual([]);
  });
});
