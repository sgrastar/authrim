/**
 * The admin audit list's default view over real SQL (SQLite, as D1 runs it): one account deletion
 * reads as one entry. The lifecycle protocol's own records (every intent, a deletion's finalize)
 * are left out by conditions in the WHERE of both the count and the page, so totals and pages
 * agree; `include_internal` shows them; each stays readable by its ID.
 */
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import type { DatabaseAdapter } from '../../../db/adapter';
import { AdminAuditLogRepository } from '../admin-audit-log';
import {
  ACCOUNT_LIFECYCLE_OUTCOME_PREFIX,
  accountLifecycleIntentId,
  accountLifecycleOutcomeId,
} from '../../../services/account-lifecycle/audit';
import {
  accountDeletionAuditAction,
  accountDeletionFinalizeAuditAction,
} from '../../../services/account-lifecycle/deletion-plan';

interface Sqlite {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint };
  };
}

const TENANT = 'tenant-a';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

function database() {
  const db = new DatabaseSync(':memory:') as Sqlite;
  db.exec(`
    CREATE TABLE admin_audit_log (id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL,
      event_kind TEXT, admin_user_id TEXT, admin_email TEXT, action TEXT NOT NULL,
      resource_type TEXT, resource_id TEXT, result TEXT NOT NULL, error_code TEXT,
      error_message TEXT, severity TEXT, ip_address TEXT, user_agent TEXT, request_id TEXT,
      session_id TEXT, before_json TEXT, after_json TEXT, metadata_json TEXT,
      detail_object_catalog_id TEXT, created_at INTEGER NOT NULL);
  `);
  const adapter = {
    query: async (sql: string, params: unknown[] = []) => db.prepare(sql).all(...params),
    queryOne: async (sql: string, params: unknown[] = []) => db.prepare(sql).get(...params) ?? null,
    getType: () => 'd1',
  } as unknown as DatabaseAdapter;
  const insert = (row: {
    id: string;
    action: string;
    actor: string;
    at: number;
    result?: string;
    userId?: string;
  }) =>
    db
      .prepare(
        `INSERT INTO admin_audit_log (id, tenant_id, event_kind, admin_user_id, action,
           resource_type, resource_id, result, severity, created_at)
         VALUES (?, ?, 'audit', ?, ?, 'user', ?, ?, 'info', ?)`
      )
      .run(
        row.id,
        TENANT,
        row.actor,
        row.action,
        row.userId ?? 'user-a',
        row.result ?? 'success',
        row.at
      );
  return { db, repository: new AdminAuditLogRepository(adapter), insert };
}

/** One lifecycle transition's records, as beginAccountLifecycleAudit writes them. */
function transition(
  insert: ReturnType<typeof database>['insert'],
  input: { userId: string; n: number; action: string; actor: string; at: number; result?: string }
) {
  const intent = accountLifecycleIntentId(input.userId, uuid(input.n));
  insert({
    id: intent,
    action: `${input.action}.requested`,
    actor: input.actor,
    at: input.at,
    userId: input.userId,
  });
  insert({
    id: accountLifecycleOutcomeId(intent),
    action: input.action,
    actor: input.actor,
    at: input.at + 1,
    result: input.result ?? 'success',
    userId: input.userId,
  });
  return { intent, outcome: accountLifecycleOutcomeId(intent) };
}

/** An administrator's deletion: the acceptance (admin-1), then the finalize (the system). */
function adminDeletion(insert: ReturnType<typeof database>['insert'], userId = 'user-a', n = 1) {
  const accepted = transition(insert, {
    userId,
    n,
    action: accountDeletionAuditAction('delete'),
    actor: 'admin-1',
    at: 1_000 + n * 10,
  });
  const finalized = transition(insert, {
    userId,
    n: n + 100,
    action: accountDeletionFinalizeAuditAction('delete'),
    actor: 'system',
    at: 1_005 + n * 10,
  });
  return { accepted, finalized };
}

describe('AdminAuditLogRepository default view (real SQL)', () => {
  it("shows an administrator's deletion once, as the administrator's acceptance", async () => {
    const { repository, insert } = database();
    const { accepted } = adminDeletion(insert);
    const page = await repository.searchAuditLogs({ tenant_id: TENANT }, { page: 1, limit: 20 });
    expect(page.items.map((row) => [row.id, row.action, row.admin_user_id])).toEqual([
      [accepted.outcome, 'user.deleted', 'admin-1'],
    ]);
    expect(page.total).toBe(1);
  });

  it('shows an automatic deletion once, as the system', async () => {
    const { repository, insert } = database();
    const accepted = transition(insert, {
      userId: 'user-b',
      n: 7,
      action: 'user.deleted',
      actor: 'system',
      at: 2_000,
    });
    transition(insert, {
      userId: 'user-b',
      n: 8,
      action: 'user.deleted.finalized',
      actor: 'system',
      at: 2_005,
    });
    const page = await repository.searchAuditLogs({ tenant_id: TENANT });
    expect(page.items.map((row) => [row.id, row.admin_user_id])).toEqual([
      [accepted.outcome, 'system'],
    ]);
    expect(page.total).toBe(1);
  });

  it('keeps a refused acceptance visible as a failure', async () => {
    const { repository, insert } = database();
    const refused = transition(insert, {
      userId: 'user-a',
      n: 3,
      action: 'user.deleted',
      actor: 'admin-1',
      at: 3_000,
      result: 'failure',
    });
    const page = await repository.searchAuditLogs({ tenant_id: TENANT, result: 'failure' });
    expect(page.items.map((row) => row.id)).toEqual([refused.outcome]);
    expect(page.total).toBe(1);
  });

  it('shows every record with include_internal', async () => {
    const { repository, insert } = database();
    const { accepted, finalized } = adminDeletion(insert);
    const page = await repository.searchAuditLogs({ tenant_id: TENANT, include_internal: true });
    expect(page.items.map((row) => row.id).sort()).toEqual(
      [accepted.intent, accepted.outcome, finalized.intent, finalized.outcome].sort()
    );
    expect(page.total).toBe(4);
  });

  it('hides the intents of every lifecycle action, not their outcomes', async () => {
    const { repository, insert } = database();
    const suspended = transition(insert, {
      userId: 'user-a',
      n: 5,
      action: 'user.suspended',
      actor: 'admin-1',
      at: 4_000,
    });
    insert({ id: 'op-1', action: 'client.updated', actor: 'admin-1', at: 4_100 });
    const page = await repository.searchAuditLogs({ tenant_id: TENANT });
    expect(page.items.map((row) => row.id)).toEqual(['op-1', suspended.outcome]);
    expect(page.total).toBe(2);
  });

  it('pages and counts the same rows', async () => {
    const { repository, insert } = database();
    // Five deletions: twenty stored records, five shown.
    const visible = [1, 2, 3, 4, 5].map((n) => adminDeletion(insert, `user-${n}`, n).accepted);
    const pages = [];
    for (let page = 1; page <= 3; page++)
      pages.push(await repository.searchAuditLogs({ tenant_id: TENANT }, { page, limit: 2 }));
    expect(pages.map((page) => page.total)).toEqual([5, 5, 5]);
    expect(pages.map((page) => page.totalPages)).toEqual([3, 3, 3]);
    expect(pages.map((page) => page.hasNext)).toEqual([true, true, false]);
    expect(pages.flatMap((page) => page.items.map((row) => row.id))).toEqual(
      visible.map((row) => row.outcome).reverse()
    );
    const all = await repository.searchAuditLogs(
      { tenant_id: TENANT, include_internal: true },
      { page: 1, limit: 100 }
    );
    expect(all.total).toBe(20);
    expect(all.items).toHaveLength(20);
  });

  it('reads a hidden record by its ID', async () => {
    const { repository, insert } = database();
    const { accepted, finalized } = adminDeletion(insert);
    for (const id of [accepted.intent, finalized.intent, finalized.outcome])
      expect((await repository.getAuditLogWithDetailReference(id))?.entry.id).toBe(id);
    expect((await repository.getAuditLog(finalized.intent))?.action).toBe(
      'user.deleted.finalized.requested'
    );
  });

  it("keeps a finalize recorded before the split (the acceptance's action) visible", async () => {
    const { repository, insert } = database();
    // Written by the previous code: its finalize carried `user.deleted`; nothing hides it.
    const old = transition(insert, {
      userId: 'user-a',
      n: 9,
      action: 'user.deleted',
      actor: 'system',
      at: 5_000,
    });
    const page = await repository.searchAuditLogs({ tenant_id: TENANT });
    expect(page.items.map((row) => row.id)).toEqual([old.outcome]);
    expect(old.outcome.startsWith(ACCOUNT_LIFECYCLE_OUTCOME_PREFIX)).toBe(true);
  });
});
