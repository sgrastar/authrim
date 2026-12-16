/**
 * The admin activity list end to end: deletions run through the shared runner (the lifecycle
 * audit's real records), read back through the admin audit routes over the log view (its SQL
 * engine), by the newest-first path (the archive and the AWS hot store) and the window path.
 * One deletion reads as one entry, naming who caused it; `include_internal` shows the protocol's
 * records; the cursor pages, the actions list, the summary and the per-admin list agree with it;
 * a hidden record is still read by its ID.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  CanonicalIdentityRepository,
  CanonicalRuntimeUserWriter,
  reconcileAccountLifecycleIntents,
  systemLifecycleAuditActor,
  type AccountLifecycleAuditActor,
  type Env,
} from '@authrim/ar-lib-core';
import { deletionFixture, TENANT, type DeletionFixture } from './helpers/account-deletion-fixture';

type Row = Record<string, string | number | null>;
type Item = Record<string, unknown>;
/** The fields of the routes' bodies the tests read. */
interface Body {
  items: Item[];
  pagination?: { has_more: boolean; next_cursor: string | null };
  total_entries?: number;
  top_actions?: unknown;
}

const archive = vi.hoisted(() => ({
  rows: [] as Row[],
  /** Read newest first (the archive's and the hot store's listing path), else by window. */
  newestFirst: true,
  newestCalls: 0,
}));

vi.mock('@authrim/ar-lib-core/services/log-iceberg-read', () => {
  class LogIcebergSnapshotExpiredError extends Error {}
  class LogIcebergOrderMismatchError extends Error {}
  const ordered = () =>
    [...archive.rows].sort((a, b) =>
      a.created_at === b.created_at
        ? String(b.id).localeCompare(String(a.id))
        : Number(b.created_at) - Number(a.created_at)
    );
  return {
    LogIcebergSnapshotExpiredError,
    LogIcebergOrderMismatchError,
    loadLogIcebergProtectedDetail: async () => null,
    readLogIcebergDataset: async (_env: unknown, input: { eventId?: string }) => ({
      rows: archive.rows.filter((row) => !input.eventId || row.id === input.eventId),
      hasArchive: true,
      consistency: 'snapshot',
      pendingDeliveries: 0,
    }),
    readLogIcebergNewestFirstPage: async (
      _env: unknown,
      input: { limit: number; after?: { at: number; id: string } }
    ) => {
      if (!archive.newestFirst) return null;
      archive.newestCalls += 1;
      const after = input.after;
      const rest = ordered().filter(
        (row) =>
          !after ||
          Number(row.created_at) < after.at ||
          (Number(row.created_at) === after.at && String(row.id) < after.id)
      );
      const rows = rest.slice(0, input.limit);
      const last = rows.at(-1);
      return {
        rows,
        hasMore: rest.length > rows.length,
        ...(last ? { last: { at: Number(last.created_at), id: String(last.id) } } : {}),
        snapshotId: 'hot.0',
        consistency: 'local_hot_only',
        pendingDeliveries: 0,
        filesRead: 0,
        filesTotal: 0,
        filesSkipped: 0,
        filesDictionarySkipped: 0,
        dictionaryFallbacks: 0,
        meter: {
          requests: 0,
          bytes: 0,
          summaryCacheHits: 0,
          summaryLaneMs: 0,
          dictionaryLaneMs: 0,
        },
      };
    },
  };
});

vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    adminAuthMiddleware:
      () => async (c: { set(key: string, value: unknown): void }, next: () => Promise<void>) => {
        c.set('adminAuth', {
          userId: 'admin-1',
          authMethod: 'password',
          permissions: ['admin:admin_audit:read', 'admin:admin_audit:detail:read'],
        });
        await next();
      },
    // The administrators' names (none here); the log view never reaches a database.
    requireDedicatedAdminDatabaseAdapter: () => ({
      query: async () => [],
      queryOne: async () => null,
    }),
    getTenantIdFromContext: () => TENANT,
  };
});
vi.mock('../admin-elevation-access', () => ({
  requireAdminPermissionOrElevationGrant: async () => ({ kind: 'direct' }),
  auditAdminSensitiveRead: async () => undefined,
}));
vi.mock('../admin-shared', () => ({ loadAdminAuditDetail: async () => null }));
vi.mock('../account-tombstone-write', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../account-tombstone-write')>()),
  prepareAccountTombstone: async () => ({ emailBlindIndex: null, retentionDays: 30 }),
}));

const { adminAuditRouter } = await import('../routes/admin-management/admin-audit');
const { deleteAccount } = await import('../account-deletion');

/** An administrator, as accountLifecycleAuditFromContext records one. */
const ADMIN: AccountLifecycleAuditActor = {
  admin_user_id: 'admin-1',
  admin_email: 'admin@example.com',
  ip_address: '192.0.2.1',
  user_agent: 'test',
  inline_metadata: {
    admin_actor_type: 'admin',
    admin_actor_id: 'admin-1',
    admin_auth_method: 'password',
  },
};

let fixture: DeletionFixture;

/** The records as the log view lists them (the row the log store keeps, its actor inline). */
function toRows(): Row[] {
  return [...fixture.auditStore.records.values()].map((record) => ({
    id: String(record.id),
    tenant_id: record.tenant_id ?? TENANT,
    admin_user_id: record.admin_user_id ?? null,
    admin_email: record.admin_email ?? null,
    action: record.action,
    resource_type: record.resource_type ?? null,
    resource_id: record.resource_id ?? null,
    result: record.result,
    severity: record.severity ?? 'info',
    metadata_json: JSON.stringify(record.inline_metadata ?? {}),
    created_at: record.created_at,
  }));
}

async function runDeletion(
  userId: string,
  actor: AccountLifecycleAuditActor,
  source: string,
  acceptanceAudited = true
) {
  await fixture.seedAccount(userId);
  const result = await deleteAccount({} as Env, {
    tenantId: TENANT,
    userId,
    core: fixture.core.adapter,
    pii: fixture.pii.adapter,
    kind: 'delete',
    source,
    email: null,
    tombstone: { deletedBy: 'admin', reason: 'admin_action', metadata: {} },
    actor,
    requestedAtMs: fixture.now.ms,
    newRequest: true,
    ports: fixture.ports({}, userId),
  });
  expect(result.acceptanceAudited).toBe(acceptanceAudited);
  // Each record its own instant, as a real run writes them.
  fixture.now.ms += 1_000;
}

async function get(path: string) {
  const app = new Hono<{ Bindings: Env }>();
  app.route('/api/admin/admin-audit-log', adminAuditRouter);
  const response = await app.fetch(
    new Request(`https://admin.example.com/api/admin/admin-audit-log${path}`),
    {}
  );
  return { status: response.status, body: await response.json<Body>() };
}

/** Every page of a listing, by its cursor. */
async function pages(query: string) {
  const items: Item[] = [];
  let cursor: string | null = null;
  for (let n = 0; n < 20; n++) {
    const { status, body } = await get(
      `?limit=1&${query}${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ''}`
    );
    expect(status).toBe(200);
    items.push(...body.items);
    cursor = body.pagination?.has_more ? body.pagination.next_cursor : null;
    if (!cursor) return items;
  }
  throw new Error('too many pages');
}

beforeEach(async () => {
  fixture = deletionFixture();
  vi.spyOn(Date, 'now').mockImplementation(() => fixture.now.ms);
  // Records are dated by the store's clock (the run's own instants).
  const store = fixture.auditStore;
  const commit = store.commit.bind(store);
  store.commit = async (row) => commit({ ...row, created_at: row.created_at ?? fixture.now.ms++ });
  await runDeletion('user-a', ADMIN, 'admin_user_delete');
  await runDeletion('user-b', systemLifecycleAuditActor('registration-cleanup'), 'cleanup');
  archive.rows = toRows();
  archive.newestCalls = 0;
  return () => {
    vi.restoreAllMocks();
    fixture.close();
  };
});

describe.each([
  ['newest first', true],
  ['window', false],
] as const)('the admin activity list (%s)', (_path, newestFirst) => {
  beforeEach(() => {
    archive.newestFirst = newestFirst;
  });

  it('shows each deletion once, naming who caused it', async () => {
    // Eight records stored: two transitions (intent and outcome) per deletion.
    expect(archive.rows).toHaveLength(8);
    const { status, body } = await get('?limit=50');
    expect(status).toBe(200);
    expect(
      body.items.map((item) => [item.action, item.resource_id, item.actor_type, item.actor_id])
    ).toEqual([
      ['user.deleted', 'user-b', 'system', 'system:registration-cleanup'],
      ['user.deleted', 'user-a', 'admin_user', 'admin-1'],
    ]);
  });

  it('pages by cursor over the same rows (hidden rows never fill a page)', async () => {
    const items = await pages('');
    expect(items.map((item) => item.resource_id)).toEqual(['user-b', 'user-a']);
    if (newestFirst) expect(archive.newestCalls).toBeGreaterThan(2);
  });

  it('shows every record with include_internal=true', async () => {
    const items = await pages('include_internal=true');
    expect(items).toHaveLength(8);
    expect(items.map((item) => item.action).sort()).toEqual(
      [
        'user.deleted',
        'user.deleted.requested',
        'user.deleted.finalized',
        'user.deleted.finalized.requested',
      ]
        .flatMap((action) => [action, action])
        .sort()
    );
  });

  it('lists only the shown actions, and every action with include_internal', async () => {
    expect((await get('/actions/list')).body).toEqual({ items: ['user.deleted'], total: 1 });
    expect((await get('/actions/list?include_internal=true')).body.items).toEqual([
      'user.deleted',
      'user.deleted.finalized',
      'user.deleted.finalized.requested',
      'user.deleted.requested',
    ]);
  });

  it("counts the rows the list shows in the summary and the administrator's list", async () => {
    const summary = (await get('/stats/summary')).body;
    expect(summary.total_entries).toBe(2);
    expect(summary.top_actions).toEqual([{ action: 'user.deleted', count: 2 }]);
    expect((await get('/stats/summary?include_internal=true')).body.total_entries).toBe(8);
    const own = (await get('/user/admin-1?limit=50')).body;
    expect(own.items.map((item: Record<string, unknown>) => item.action)).toEqual(['user.deleted']);
    expect((await get('/user/admin-1?limit=50&include_internal=true')).body.items).toHaveLength(2);
  });

  it('refuses an include_internal that is not true or false', async () => {
    for (const path of ['?include_internal=1', '/actions/list?include_internal=yes'])
      expect((await get(path)).status).toBe(400);
    expect((await get('?include_internal=false')).body.items).toHaveLength(2);
  });

  it('reads a hidden record by its ID', async () => {
    const hidden = archive.rows.filter((row) => row.action !== 'user.deleted');
    expect(hidden).toHaveLength(6);
    for (const row of hidden) {
      const { status, body } = await get(`/${encodeURIComponent(String(row.id))}`);
      expect(status).toBe(200);
      expect(body).toMatchObject({ id: row.id, action: row.action });
    }
  });
});

describe("a deletion whose acceptance record did not land as the request's", () => {
  const isAcceptanceOutcome = (row: { id?: string; action: string }) =>
    row.action === 'user.deleted' && !!row.id?.startsWith('account-lifecycle-outcome:');

  /** The default view's rows for one account. */
  async function shown(userId: string) {
    archive.rows = toRows();
    archive.newestFirst = true;
    const { body } = await get('?limit=50');
    return body.items
      .filter((item) => item.resource_id === userId)
      .map((item) => [item.action, item.actor_type, item.actor_id]);
  }

  it('shows the finalize, by the system, when the acceptance outcome failed', async () => {
    const store = fixture.auditStore;
    const commit = store.commit.bind(store);
    store.commit = async (row) => {
      if (isAcceptanceOutcome(row) && row.admin_user_id === 'admin-1')
        throw new Error('admin_audit_unavailable');
      return commit(row);
    };
    await runDeletion('user-c', ADMIN, 'admin_user_delete', false);
    expect(await shown('user-c')).toEqual([
      ['user.deleted', 'system', 'system:account-deletion-recovery'],
    ]);
    // The normal path beside it still shows its one row, the requester's.
    expect(await shown('user-a')).toEqual([['user.deleted', 'admin_user', 'admin-1']]);
  });

  it("never counts a visible finalize as the acceptance, even under the request's own actor", async () => {
    const store = fixture.auditStore;
    const commit = store.commit.bind(store);
    // The first `user.deleted` outcome (the acceptance's) fails; the finalize's then lands.
    let failed = false;
    store.commit = async (row) => {
      if (isAcceptanceOutcome(row) && row.resource_id === 'user-c' && !failed) {
        failed = true;
        throw new Error('admin_audit_unavailable');
      }
      return commit(row);
    };
    // The request's actor is the runner's own system actor: only the operation tells the
    // finalize (`<deletion id>#deleted`) from the acceptance.
    await runDeletion(
      'user-c',
      systemLifecycleAuditActor('account-deletion-recovery'),
      'cleanup',
      false
    );
    expect(await shown('user-c')).toEqual([
      ['user.deleted', 'system', 'system:account-deletion-recovery'],
    ]);
  });

  it('shows the finalize too when the store cannot tell whether the acceptance landed', async () => {
    const store = fixture.auditStore;
    const pending = store.pendingIntents.bind(store);
    let finalizing = false;
    const commit = store.commit.bind(store);
    store.commit = async (row) => {
      if (isAcceptanceOutcome(row)) finalizing = true;
      return commit(row);
    };
    // The first read after the acceptance (the finalize's check) fails; later ones answer.
    store.pendingIntents = async (input) => {
      if (finalizing) {
        finalizing = false;
        throw new Error('admin_audit_unavailable');
      }
      return pending(input);
    };
    await runDeletion('user-c', ADMIN, 'admin_user_delete');
    expect(await shown('user-c')).toEqual([
      ['user.deleted', 'system', 'system:account-deletion-recovery'],
      ['user.deleted', 'admin_user', 'admin-1'],
    ]);
  });

  it('is not audited when the store kept an earlier record under the outcome ID', async () => {
    const store = fixture.auditStore;
    const commit = store.commit.bind(store);
    store.commit = async (row) => {
      if (!isAcceptanceOutcome(row)) return commit(row);
      // The reconciler wrote its outcome under this ID first (under the intent's own action, a
      // success, by the system, without the operation); the receipt is recovered for that record
      // (D1's recover-on-existing-id), and this row's content is not stored.
      await commit({
        ...row,
        admin_user_id: 'system',
        metadata: { intent_id: row.metadata?.intent_id, reconciled: true },
        inline_metadata: {
          admin_actor_type: 'system',
          admin_actor_id: 'system:account-lifecycle-reconcile',
        },
      });
      return { stored: 'existing' };
    };
    await runDeletion('user-c', ADMIN, 'admin_user_delete', false);
  });
});

describe('a deletion whose outcomes the reconciler records', () => {
  const isOutcome = (row: { id?: string }) => !!row.id?.startsWith('account-lifecycle-outcome:');

  /** The rows of one account: the default view's, and every record's. */
  async function rowsOf(userId: string) {
    archive.rows = toRows();
    archive.newestFirst = true;
    const pick = (items: Item[]) =>
      items
        .filter((item) => item.resource_id === userId)
        .map((item) => [item.action, item.actor_id]);
    return {
      shown: pick((await get('?limit=50')).body.items),
      all: pick((await get('?limit=50&include_internal=true')).body.items),
    };
  }

  /** Settles the account's intents left without an outcome, as the next transition or sweep. */
  async function reconcile(userId: string, listsAction: boolean) {
    const store = fixture.auditStore;
    await reconcileAccountLifecycleIntents({
      store: listsAction
        ? store
        : {
            commit: (row) => store.commit(row),
            exists: (id) => store.exists(id),
            // The Admin database lists receipts only: no action.
            pendingIntents: async (input) =>
              (await store.pendingIntents(input)).map(({ id, tenant_id }) => ({ id, tenant_id })),
          },
      core: fixture.core.adapter,
      tenantId: TENANT,
      userId,
      now: fixture.now.ms,
    });
  }

  /** Makes the outcome commits `lost` names fail (the request ended before them). */
  function loseOutcomes(lost: (row: { action: string; resource_id?: string }) => boolean) {
    const store = fixture.auditStore;
    const commit = store.commit.bind(store);
    store.commit = async (row) => {
      if (isOutcome(row) && row.resource_id === 'user-c' && lost(row))
        throw new Error('admin_audit_unavailable');
      return commit(row);
    };
    return () => {
      store.commit = commit;
    };
  }

  it.each([
    ['listed with its intent', true],
    ["read from the account's Core marker", false],
  ] as const)(
    'keeps a lost finalize outcome hidden: the acceptance stays the one row (action %s)',
    async (_label, listsAction) => {
      const restore = loseOutcomes((row) => row.action === 'user.deleted.finalized');
      await runDeletion('user-c', ADMIN, 'admin_user_delete');
      restore();
      expect((await rowsOf('user-c')).shown).toEqual([['user.deleted', 'admin-1']]);
      await reconcile('user-c', listsAction);
      const rows = await rowsOf('user-c');
      // Not a second visible row (the reconciled `user.lifecycle_changed` it was before).
      expect(rows.shown).toEqual([['user.deleted', 'admin-1']]);
      expect(rows.all).toContainEqual([
        'user.deleted.finalized',
        'system:account-lifecycle-reconcile',
      ]);
      expect(rows.all.map(([action]) => action)).not.toContain('user.lifecycle_changed');
    }
  );

  it.each([
    ['listed with its intent', true],
    ["read from the account's Core marker", false],
  ] as const)(
    'never leaves a deletion without a visible row when every outcome was lost (action %s)',
    async (_label, listsAction) => {
      const restore = loseOutcomes(() => true);
      await runDeletion('user-c', ADMIN, 'admin_user_delete', false);
      restore();
      // No outcome landed: the acceptance's intent was still open when the finalize ran, so the
      // finalize took the acceptance's (visible) action (fail visible).
      expect((await rowsOf('user-c')).shown).toEqual([]);
      await reconcile('user-c', listsAction);
      expect((await rowsOf('user-c')).shown).toEqual([
        ['user.deleted', 'system:account-lifecycle-reconcile'],
        ['user.deleted', 'system:account-lifecycle-reconcile'],
      ]);
    }
  );
});

describe('an admin profile update', () => {
  async function updateProfile(userId: string, settleOutcome: boolean) {
    await fixture.seedAccount(userId);
    fixture.seedPersonalData(userId, { email: `${userId}@example.com` });
    const writer = new CanonicalRuntimeUserWriter(
      new CanonicalIdentityRepository(fixture.core.adapter, TENANT),
      fixture.pii.adapter
    );
    const result = await writer.updateExistingUser({
      userId,
      tenantId: TENANT,
      changes: { fields: { name: 'Renamed' } },
      audit: {
        store: fixture.auditStore,
        action: 'user.updated',
        actor: ADMIN,
        metadata: { changed_fields: ['name'] },
      },
    });
    expect(result).toMatchObject({ status: 'ran', phases: { core: 'applied' } });
    if (settleOutcome && result.status === 'ran') await result.recordOutcome();
    fixture.now.ms += 1_000;
  }

  async function shown(userId: string) {
    archive.rows = toRows();
    archive.newestFirst = true;
    const { body } = await get('?limit=50');
    return body.items
      .filter((item) => item.resource_id === userId)
      .map((item) => [item.action, item.result, item.actor_type, item.actor_id]);
  }

  it('reads as one entry, by the administrator', async () => {
    await updateProfile('user-u', true);
    expect(await shown('user-u')).toEqual([['user.updated', 'success', 'admin_user', 'admin-1']]);
  });

  it('reads as one entry when reconciliation records its outcome', async () => {
    await updateProfile('user-v', false);
    fixture.now.ms += 10 * 60_000;
    await reconcileAccountLifecycleIntents({
      store: fixture.auditStore,
      core: fixture.core.adapter,
      tenantId: TENANT,
      userId: 'user-v',
      now: fixture.now.ms,
      olderThanMs: 60_000,
    });
    // Recorded by the reconciler (as every reconciled outcome is), still one entry.
    expect(await shown('user-v')).toEqual([
      ['user.updated', 'failure', 'system', 'system:account-lifecycle-reconcile'],
    ]);
  });
});
