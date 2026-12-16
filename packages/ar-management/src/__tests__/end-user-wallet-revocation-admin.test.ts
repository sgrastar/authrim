import { beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import {
  openRevocationStore,
  TENANT,
  type RevocationStore,
} from './helpers/end-user-revocation-fixture';

const mocks = vi.hoisted(() => ({
  stepUp: vi.fn(async (_c: unknown, _descriptor: unknown): Promise<Response | null> => null),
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
  adminEndUserRevokeByWalletHandler,
  adminEndUserWalletsListHandler,
} from '../end-user-wallet-revocation-admin';

function app() {
  const hono = new Hono<{ Bindings: Env }>();
  hono.use('*', async (c, next) => {
    (c as unknown as { set: (k: string, v: unknown) => void }).set('adminAuth', mocks.auth());
    await next();
  });
  hono.get('/w', adminEndUserWalletsListHandler);
  hono.post('/r', adminEndUserRevokeByWalletHandler);
  return hono;
}
const baseTime = (offsetMs = -1000) => new Date(Date.now() + offsetMs).toISOString();
const post = (body: unknown) =>
  app().request('/r', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });

describe('end-user wallet revocation admin API', () => {
  let store: RevocationStore;
  const written = () => ({
    audit: (store.db.prepare('SELECT COUNT(*) AS c FROM core_audit_events').get() as { c: number })
      .c,
    outbox: (
      store.db
        .prepare(
          "SELECT COUNT(*) AS c FROM core_event_outbox WHERE outbox_kind = 'credential_revocation'"
        )
        .get() as { c: number }
    ).c,
  });

  beforeEach(async () => {
    vi.clearAllMocks();
    store = openRevocationStore();
    mocks.adapter = store.adapter;
    mocks.auth.mockReturnValue({ userId: 'admin-1' });
    mocks.stepUp.mockResolvedValue(null);
    await store.seedCredential({ index: 1, id: 'c1', wallet: 'w-b', status: 'active' });
    await store.seedCredential({ index: 2, id: 'c2', wallet: 'w-a', status: 'suspended' });
    await store.seedCredential({ index: 3, id: 'c3', wallet: 'w-a', status: 'pending' });
    await store.seedCredential({ index: 4, id: 'c4', wallet: 'w-a', status: 'revoked' });
    await store.seedCredential({ index: 5, id: 'a1', mode: 'admin_haip' });
    // Created after any base time the tests use: neither listed nor counted nor revoked.
    await store.seedCredential({
      index: 6,
      id: 'late',
      wallet: 'w-a',
      createdAt: Date.now() + 60_000,
    });
  });

  it('lists wallets with live credential counts, sorted', async () => {
    const response = await app().request('/w');
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const listed = await response.json<{ as_of: string; wallets: unknown[] }>();
    expect(Number.isNaN(Date.parse(listed.as_of))).toBe(false);
    expect({ wallets: listed.wallets }).toEqual({
      wallets: [
        { client_id: 'w-a', credential_count: 2 },
        { client_id: 'w-b', credential_count: 1 },
      ],
    });
  });

  it('answers 503 when the wallets cannot be read', async () => {
    mocks.adapter = null;
    expect((await app().request('/w')).status).toBe(503);
  });

  it('accepts a revoke with 202, bound to the tenant and the client id, writing audit and event', async () => {
    const base = baseTime();
    const response = await post({ client_id: 'w-a', base_time: base });
    expect(response.status).toBe(202);
    const body = await response.json<Record<string, unknown>>();
    expect(body).toMatchObject({ client_id: 'w-a', credential_count: 2, base_time: base });
    const baseMs = Date.parse(base);
    expect(mocks.stepUp.mock.calls[0][1]).toMatchObject({
      operation: 'end_user_credentials.revoke_by_wallet',
      targetTenantId: 'tenant-a',
      targetIds: ['w-a'],
      params: { client_id: 'w-a', base_time: base },
    });
    const audit = store.db
      .prepare('SELECT * FROM core_audit_events WHERE id = ?')
      .get(body.operation_id as string) as Record<string, unknown>;
    expect(audit).toMatchObject({
      event_type: 'credential_issuance.end_user.revoke_by_wallet.requested',
      actor_type: 'admin',
      actor_id: 'admin-1',
      event_at: baseMs,
    });
    const event = store.db
      .prepare("SELECT * FROM core_event_outbox WHERE outbox_kind = 'credential_revocation'")
      .get() as Record<string, unknown>;
    expect(event).toMatchObject({
      event_type: 'wallet.revoke',
      dedupe_key: `wallet:${String(body.operation_id)}`,
      status: 'pending',
    });
    expect(JSON.parse(event.payload_json as string)).toEqual({
      tenant_id: 'tenant-a',
      client_id: 'w-a',
      base_time_ms: baseMs,
      requested_by: 'admin-1',
    });
    // Accepted, not performed.
    expect(store.credential('c2').status).toBe('suspended');
  });

  it('binds a different base time to a different step-up operation', async () => {
    await post({ client_id: 'w-a', base_time: baseTime(-2000) });
    await post({ client_id: 'w-a', base_time: baseTime(-3000) });
    const times = mocks.stepUp.mock.calls.map(
      (call) => (call[1] as { params: { base_time: string } }).params.base_time
    );
    expect(times[0]).not.toBe(times[1]);
  });

  it('refuses a missing, malformed, future or expired base_time before the step-up', async () => {
    const cases: [unknown, RegExp][] = [
      [undefined, /base_time/u],
      ['yesterday', /base_time/u],
      [12345, /base_time/u],
      [baseTime(60_000), /future/u],
      [baseTime(-16 * 60 * 1000), /expired/u],
    ];
    for (const [value, message] of cases) {
      const response = await post({ client_id: 'w-a', base_time: value });
      expect(response.status).toBe(400);
      const body = await response.json<{ error: string; error_description: string }>();
      expect(body.error).toBe('invalid_request');
      expect(body.error_description).toMatch(message);
    }
    // A little ahead of the clock is skew, not a refusal.
    expect((await post({ client_id: 'w-a', base_time: baseTime(2000) })).status).toBe(202);
    expect(mocks.stepUp).toHaveBeenCalledTimes(1);
  });

  it('writes nothing when the step-up refuses', async () => {
    mocks.stepUp.mockResolvedValue(new Response('{"error":"step_up_required"}', { status: 403 }));
    expect((await post({ client_id: 'w-a', base_time: baseTime() })).status).toBe(403);
    expect(written()).toEqual({ audit: 0, outbox: 0 });
  });

  it('refuses a bad body before the step-up and a missing admin identity', async () => {
    for (const body of [
      'nope',
      '[]',
      {},
      { client_id: '' },
      { client_id: 7 },
      { client_id: 'a\nb' },
    ]) {
      expect((await post(body)).status).toBe(400);
    }
    expect((await post({ client_id: 'x'.repeat(257) })).status).toBe(400);
    expect(mocks.stepUp).not.toHaveBeenCalled();
    mocks.auth.mockReturnValue(undefined);
    expect((await post({ client_id: 'w-a', base_time: baseTime() })).status).toBe(401);
    expect(written()).toEqual({ audit: 0, outbox: 0 });
  });

  it('answers 503 without spending the step-up when the credentials are unreadable', async () => {
    mocks.adapter = null;
    expect((await post({ client_id: 'w-a', base_time: baseTime() })).status).toBe(503);
    expect(mocks.stepUp).not.toHaveBeenCalled();
  });

  it('reports a failed write as 500 and leaves nothing behind', async () => {
    mocks.adapter = {
      ...store.adapter,
      batch: async () => {
        throw new Error('boom');
      },
    };
    expect((await post({ client_id: 'w-a', base_time: baseTime() })).status).toBe(500);
    expect(written()).toEqual({ audit: 0, outbox: 0 });
    expect(TENANT).toBe('tenant-a');
  });
});
