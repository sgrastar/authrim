import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { requestEndUserReevaluation } from '@authrim/ar-lib-core';
import type { Env } from '@authrim/ar-lib-core';
import { openTemplatedCoreStore } from './helpers/core-schema-sqlite';
import { openRevocationStore, type RevocationStore } from './helpers/end-user-revocation-fixture';

const mocks = vi.hoisted(() => ({
  stepUp: vi.fn(
    async (_c: unknown, _descriptor: Record<string, unknown>): Promise<Response | null> => null
  ),
  auth: vi.fn((): { userId?: string } | undefined => ({ userId: 'admin-1' })),
  adapter: null as object | null,
}));

vi.mock('../admin-step-up-gate', () => ({ requireAdminStepUp: mocks.stepUp }));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  return {
    ...actual,
    getTenantIdFromContext: () => 'tenant-a',
    getLogger: () => ({
      module: () => ({ error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() }),
    }),
    resolveTenantMetadataContext: async () => {
      if (!mocks.adapter) throw new Error('db down');
      return { coreDb: mocks.adapter };
    },
    ensureDatabaseAdapter: (db: unknown) => db,
  };
});

import {
  adminEndUserEventRequeueHandler,
  adminEndUserEventsListHandler,
  adminEndUserReevaluateHandler,
} from '../end-user-credential-events-admin';

function app() {
  const hono = new Hono<{ Bindings: Env }>();
  hono.use('*', async (c, next) => {
    (c as unknown as { set: (k: string, v: unknown) => void }).set('adminAuth', mocks.auth());
    await next();
  });
  hono.get('/events', adminEndUserEventsListHandler);
  hono.post('/events/:id/requeue', adminEndUserEventRequeueHandler);
  hono.post('/reevaluate', adminEndUserReevaluateHandler);
  return hono;
}

describe('end-user credential revocation events admin API', () => {
  let store: RevocationStore;
  const count = (sql: string) => (store.db.prepare(sql).get() as { c: number }).c;

  beforeEach(() => {
    vi.clearAllMocks();
    store = openRevocationStore(openTemplatedCoreStore);
    mocks.adapter = store.adapter;
    mocks.auth.mockReturnValue({ userId: 'admin-1' });
    mocks.stepUp.mockResolvedValue(null);
    store.seedEvent({
      id: 'dead-1',
      type: 'user.force_revoke',
      status: 'dead_letter',
      payload: '{"user_id":"secret-user"}',
    });
    store.db
      .prepare(
        "UPDATE core_event_outbox SET last_error_code = 'status_conflict', dead_lettered_at = 2000, attempt_count = 10 WHERE id = 'dead-1'"
      )
      .run();
    store.seedEvent({ id: 'live-1', status: 'pending' });
  });
  afterEach(() => store.db.close());

  const post = (path: string) => app().request(path, { method: 'POST' });

  it('lists dead letters only, without the payload', async () => {
    const response = await app().request('/events?status=dead_letter');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const text = await response.text();
    expect(text).not.toContain('secret-user');
    expect(JSON.parse(text)).toEqual({
      events: [
        {
          id: 'dead-1',
          type: 'user.force_revoke',
          last_error_code: 'status_conflict',
          attempts: 10,
          created_at: new Date(1_000 * 1000).toISOString(),
          dead_lettered_at: new Date(2_000 * 1000).toISOString(),
        },
      ],
    });
  });

  it('refuses another status and answers 503 when the events cannot be read', async () => {
    expect((await app().request('/events?status=pending')).status).toBe(400);
    mocks.adapter = null;
    expect((await app().request('/events')).status).toBe(503);
  });

  it('requeues a dead letter behind step-up, with an audit row, and runs it again', async () => {
    const response = await post('/events/dead-1/requeue');
    expect(response.status).toBe(202);
    const body = await response.json<{ operation_id: string; event_id: string }>();
    expect(body.event_id).toBe('dead-1');
    expect(mocks.stepUp).toHaveBeenCalledTimes(1);
    expect(mocks.stepUp.mock.calls[0][1]).toMatchObject({
      operation: 'end_user_credentials.requeue_event',
      targetTenantId: 'tenant-a',
      targetIds: ['dead-1'],
    });
    expect(store.event('dead-1')).toMatchObject({
      status: 'pending',
      attempt_count: 0,
      last_error_code: null,
    });
    expect(
      count(
        "SELECT COUNT(*) AS c FROM core_audit_events WHERE event_type = 'credential_issuance.end_user.event.requeued'"
      )
    ).toBe(1);
  });

  it('is 404 for an event that is not dead-lettered, or does not exist, and writes nothing', async () => {
    expect((await post('/events/live-1/requeue')).status).toBe(404);
    expect((await post('/events/nope/requeue')).status).toBe(404);
    expect(mocks.stepUp).not.toHaveBeenCalled();
    expect(count('SELECT COUNT(*) AS c FROM core_audit_events')).toBe(0);
    // Requeuing twice: the second finds it pending.
    expect((await post('/events/dead-1/requeue')).status).toBe(202);
    expect((await post('/events/dead-1/requeue')).status).toBe(404);
  });

  it('stops at the step-up refusal without changing anything', async () => {
    mocks.stepUp.mockResolvedValue(new Response('step-up', { status: 403 }));
    expect((await post('/events/dead-1/requeue')).status).toBe(403);
    expect(store.event('dead-1').status).toBe('dead_letter');
    expect(count('SELECT COUNT(*) AS c FROM core_audit_events')).toBe(0);
  });

  it('is 401 without an admin identity', async () => {
    mocks.auth.mockReturnValue(undefined);
    expect((await post('/events/dead-1/requeue')).status).toBe(401);
    expect((await post('/reevaluate')).status).toBe(401);
  });

  it('refuses a re-evaluation while the setting was never saved', async () => {
    expect((await post('/reevaluate')).status).toBe(409);
    expect(mocks.stepUp).not.toHaveBeenCalled();
  });

  it('accepts a re-evaluation bound to the setting revision, with audit, behind step-up', async () => {
    store.setSetting(true, 7);
    const response = await post('/reevaluate');
    expect(response.status).toBe(202);
    expect(await response.json()).toMatchObject({ revision: 7 });
    expect(mocks.stepUp.mock.calls[0][1]).toMatchObject({
      operation: 'end_user_credentials.reevaluate',
      params: { revision: 7 },
    });
    const queued = store.db
      .prepare(
        "SELECT event_type, payload_json FROM core_event_outbox WHERE event_type = 'policy.reevaluate'"
      )
      .all() as Array<{ event_type: string; payload_json: string }>;
    expect(queued).toHaveLength(1);
    expect(JSON.parse(queued[0].payload_json)).toMatchObject({ revision: 7 });
    expect(
      count(
        "SELECT COUNT(*) AS c FROM core_audit_events WHERE event_type = 'credential_issuance.end_user.reevaluate.requested'"
      )
    ).toBe(1);
  });

  it('writes nothing when step-up refuses a re-evaluation', async () => {
    store.setSetting(true, 7);
    mocks.stepUp.mockResolvedValue(new Response('step-up', { status: 403 }));
    expect((await post('/reevaluate')).status).toBe(403);
    expect(
      count("SELECT COUNT(*) AS c FROM core_event_outbox WHERE event_type = 'policy.reevaluate'")
    ).toBe(0);
  });

  it('pages the dead letters by (created_at, id) and requeues one beyond any first page', async () => {
    store.db.prepare("DELETE FROM core_event_outbox WHERE id = 'dead-1'").run();
    const insert = store.db.prepare(
      `INSERT INTO core_event_outbox (id, tenant_id, outbox_kind, topic, event_type, event_version,
         dedupe_key, status, attempt_count, max_attempts, payload_json, created_at, updated_at,
         last_error_code, dead_lettered_at)
       VALUES (?, 'tenant-a', 'credential_revocation', 'credential.revocation', 'policy.revoke', 1,
         ?, 'dead_letter', 10, 10, '{}', ?, ?, 'x', 5)`
    );
    // 130 dead letters; several share a created_at so the id tie-break matters.
    for (let i = 0; i < 130; i += 1) {
      insert.run(`d-${String(i).padStart(3, '0')}`, `k${i}`, 1_000 + Math.floor(i / 3), 1_000);
    }
    const first = await (
      await app().request('/events')
    ).json<{
      events: Array<{ id: string }>;
      next_cursor?: string;
    }>();
    expect(first.events).toHaveLength(100);
    expect(first.next_cursor).toBeTruthy();
    const second = await (
      await app().request(`/events?cursor=${first.next_cursor}`)
    ).json<{ events: Array<{ id: string }>; next_cursor?: string }>();
    expect(second.events).toHaveLength(30);
    expect(second.next_cursor).toBeUndefined();
    const ids = [...first.events, ...second.events].map((event) => event.id);
    expect(new Set(ids).size).toBe(130);
    expect(ids).toEqual([...ids].sort());
    expect((await app().request('/events?cursor=%25%25')).status).toBe(400);
    // The 130th is requeued directly, not found through a first page.
    expect((await post('/events/d-129/requeue')).status).toBe(202);
    expect(store.event('d-129').status).toBe('pending');
  });

  it('a re-evaluation that loses the setting-revision race writes neither audit nor event', async () => {
    store.setSetting(true, 8);
    await expect(
      requestEndUserReevaluation(store.adapter, {
        tenantId: 'tenant-a',
        actorId: 'admin-1',
        operationId: 'op-stale',
        nowMs: 1_700_000_000_000,
        revision: 7,
      })
    ).rejects.toThrow();
    expect(count('SELECT COUNT(*) AS c FROM core_audit_events')).toBe(0);
    expect(
      count("SELECT COUNT(*) AS c FROM core_event_outbox WHERE event_type = 'policy.reevaluate'")
    ).toBe(0);
  });
});
