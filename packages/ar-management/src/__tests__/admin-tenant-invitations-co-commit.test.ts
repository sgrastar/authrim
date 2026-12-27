// Creating and cancelling a tenant's invitation where the deployment records such writes between
// an intent and an outcome, over real SQLite Core and Lookup databases and the real protocol: the
// invitation and its audit marker commit together or not at all, and the discovery alias follows
// the row, whatever stops in between. The Admin database's records are kept in memory.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resolve } from 'node:path';
import {
  createLookupAliasIndex,
  createSqlLookupAliasDirectory,
  type DatabaseAdapter,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
import { holdBatchRowExpectations } from './helpers/batch-row-expectations';
import { openTemplatedCoreStore, sqliteAdapterFor } from './helpers/core-schema-sqlite';
import { DatabaseSync, type SQLiteDatabase } from './test-sqlite';

const state = vi.hoisted(() => ({
  core: null as DatabaseAdapter | null,
  records: [] as Array<{ id: string; action: string; result: string; metadata: unknown }>,
  refuseRecord: null as ((id: string) => boolean) | null,
  deliver: vi.fn(),
  recordAfter: vi.fn(),
}));
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  createAuthContextFromHono: () => ({ coreAdapter: state.core }),
  getLogger: () => ({ module: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }),
  produceNotificationDelivery: state.deliver,
  requireDedicatedAdminDatabaseAdapter: () => ({ query: async () => [], batch: async () => [] }),
  AdminAuditLogRepository: class {
    async prepareAuditLog(row: { id: string; action: string; result: string; metadata: unknown }) {
      if (state.refuseRecord?.(row.id)) throw new Error('admin_audit_write_failed');
      state.records.push(row);
      return { statements: [], confirm: async () => undefined };
    }
  },
  createErrorResponse: (_c: unknown, code: string) =>
    Response.json({ error_code: code }, { status: code === 'AR130005' ? 500 : 404 }),
}));
vi.mock('../admin-shared', () => ({
  buildAdminAuditRow: async (_c: unknown, row: object, scope: object) => ({
    admin_user_id: 'admin-1',
    ...row,
    ...scope,
  }),
}));
vi.mock('../single-tenant-guard', () => ({ ensureSupportedTenantId: async () => null }));
vi.mock('../admin-tenant-access', () => ({
  requireTenantResourceAccess: async () => null,
  getAdminAuth: () => ({ adminId: 'admin-1', maxGrantTier: 3 }),
}));
vi.mock('../capability-authorization', () => ({ refuseWhileCapabilityOff: async () => null }));
vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: state.recordAfter }));
import {
  cancelTenantInvitationHandler,
  createTenantInvitationHandler,
  listTenantInvitationsHandler,
} from '../admin-tenant-invitations';
import { reconcileAdminDirectoryIntents } from '../admin-directory-audited-mutation';

type Handler = (c: never) => Promise<Response>;
let store: ReturnType<typeof openTemplatedCoreStore>;
let lookup: SQLiteDatabase;
/** Set to have the Lookup database refuse its writes. */
let lookupDown = false;

const ENV = {
  ADMIN_DIRECTORY_AUDIT_CO_COMMIT: 'enabled',
  ISSUER_URL: 'https://id.example.test',
  RUNTIME_DATA_PORTS: { invitationTenant: 'host_tenant' },
  TENANT_INFO_ISSUER: { loginOriginOf: () => 'https://login.example.test' },
  LOOKUP_ALIAS_DIRECTORY: undefined as unknown,
};

const LOOKUP_MIGRATIONS = resolve(__dirname, '../../../../migrations/lookup/d1');

/** The real alias directory over a real Lookup database, as the AWS runtime composes it. */
function openLookup() {
  lookup = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(LOOKUP_MIGRATIONS)) lookup.exec(sql);
  const adapter = sqliteAdapterFor(lookup);
  const batch = adapter.batch.bind(adapter);
  adapter.batch = async (statements: PreparedStatement[]) => {
    if (lookupDown) throw new Error('lookup_unavailable');
    return batch(statements);
  };
  return createSqlLookupAliasDirectory({
    database: adapter,
    routeProjection: () => ({
      schemaVersion: 1,
      tenantRouteGeneration: 1,
      residencyPolicyId: 'builtin:residency:default',
      target: {
        dataRole: 'tenant_core/default',
        residencyPartition: 'default',
        shardId: 'tenant-default-a',
        bindingRef: 'TEST_TDB_DEFAULT_A',
        requiredBindingRouteGeneration: 1,
      },
    }),
  });
}
/** The state of the alias of `token`; null when none was written. */
async function aliasState(token: unknown): Promise<string | null> {
  const { digest } = await createLookupAliasIndex('invitation_token', String(token));
  const row = lookup
    .prepare('SELECT lifecycle_state FROM lookup_tenant_aliases WHERE alias_sha256_digest = ?')
    .get(digest) as { lifecycle_state: string } | undefined;
  return row?.lifecycle_state ?? null;
}
const aliasStates = () =>
  (
    lookup.prepare('SELECT lifecycle_state FROM lookup_tenant_aliases').all() as Array<{
      lifecycle_state: string;
    }>
  ).map((row) => row.lifecycle_state);
/** The scheduled reconciliation of the last intent recorded, which has no outcome. */
const reconcileLast = () => {
  const intent = state.records.filter(({ id }) => id.startsWith('admin-directory-intent-')).at(-1);
  return reconcileAdminDirectoryIntents({
    env: ENV as never,
    admin: {
      query: async () => [{ id: intent?.id, tenant_id: 'tenant-a' }],
      queryOne: async () => null,
      batch: async () => [],
    } as never,
    core: store.adapter,
  });
};
/** Has the Core database refuse the marker of every batch from now on. */
const breakMarkers = () => {
  const { adapter } = store;
  const batch = adapter.batch;
  adapter.batch = (statements: PreparedStatement[]) =>
    batch(
      statements.map((statement) =>
        statement.sql.includes('INSERT INTO idempotency_records')
          ? { ...statement, sql: statement.sql.replace('idempotency_records', 'missing_table') }
          : statement
      )
    );
};

async function call(handler: Handler, params: Record<string, string>, body: unknown = {}) {
  const response = await handler({
    req: { param: (name: string) => params[name], query: () => undefined, json: async () => body },
    env: ENV,
    get: (key: string) => (key === 'adminAuth' ? { adminId: 'admin-1' } : 'tenant-a'),
    json: (value: unknown, status = 200) => Response.json(value, { status }),
  } as never);
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}
const create = (body: unknown = {}) =>
  call(createTenantInvitationHandler as Handler, { id: 'tenant-a' }, body);
const cancel = (id: string) =>
  call(cancelTenantInvitationHandler as Handler, { id: 'tenant-a', inv_id: id });
const count = (table: string) =>
  Number((store.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
const recorded = () =>
  state.records.map(({ action, result }) => [action, result] as [string, string]);
/** Runs `change` just before the batch whose first statement contains `sql`. */
function beforeBatch(sql: string, change: () => void): void {
  const core = store.adapter;
  const batch = core.batch;
  core.batch = async (statements: PreparedStatement[]) => {
    if (statements[0].sql.includes(sql)) change();
    return batch(statements);
  };
}

beforeEach(() => {
  store = openTemplatedCoreStore();
  holdBatchRowExpectations(store, 'rolled_back');
  state.core = store.adapter satisfies DatabaseAdapter;
  lookupDown = false;
  ENV.LOOKUP_ALIAS_DIRECTORY = openLookup();
  state.records = [];
  state.refuseRecord = null;
  state.deliver.mockReset().mockResolvedValue({ delivery: 'delivered' });
  state.recordAfter.mockReset();
});
afterEach(() => {
  store.db.close();
  lookup.close();
});

describe('an invitation recorded with an intent', () => {
  it('commits with its marker, then activates its alias, and answers the link of the sign-in host', async () => {
    const created = await create({ invited_email: 'new@example.test', max_uses: 3 });
    expect(created).toMatchObject({ status: 201, body: { email_sent: true } });
    const { id, token, invite_url: url } = created.body;
    expect(url).toBe(`https://login.example.test/discover?invite_token=${String(token)}`);
    expect(store.db.prepare('SELECT id, token, max_uses FROM tenant_invitations').all()).toEqual([
      { id, token, max_uses: 3 },
    ]);
    expect(
      store.db.prepare('SELECT status, resource_id, tenant_id FROM idempotency_records').all()
    ).toEqual([{ status: 'completed', resource_id: id, tenant_id: 'tenant-a' }]);
    expect(await aliasState(token)).toBe('active');
    expect(recorded()).toEqual([
      ['tenant_invitation.create.requested', 'success'],
      ['tenant_invitation.create', 'success'],
    ]);
    expect(state.records[1].metadata).toMatchObject({
      tenant_id: 'tenant-a',
      invited_email: 'new@example.test',
      email_requested: true,
    });
    // The link is a secret: no record holds it.
    expect(JSON.stringify(state.records)).not.toContain(String(token));
    expect(state.recordAfter).not.toHaveBeenCalled();
  });

  it('activates the alias of an invitation whose request ended before it did, once reconciled', async () => {
    // The Lookup database takes the preparation, then stops answering.
    beforeBatch('INSERT INTO tenant_invitations', () => (lookupDown = true));
    expect((await create()).status).not.toBe(201);
    expect(count('tenant_invitations')).toBe(1);
    expect(aliasStates()).toEqual(['pending']);

    lookupDown = false;
    expect(await reconcileLast()).toEqual({ settled: 1 });
    expect(aliasStates()).toEqual(['active']);
    expect(recorded().at(-1)).toEqual(['tenant_invitation.create', 'success']);
  });

  it('leaves no invitation, sends nothing and writes no alias when the intent cannot be recorded', async () => {
    state.refuseRecord = (id) => id.startsWith('admin-directory-intent-');
    expect((await create({ invited_email: 'new@example.test' })).status).not.toBe(201);
    expect([count('tenant_invitations'), count('idempotency_records')]).toEqual([0, 0]);
    expect(aliasStates()).toEqual([]);
    expect(state.deliver).not.toHaveBeenCalled();
  });

  it('leaves no invitation when its marker cannot be written', async () => {
    breakMarkers();
    expect((await create({ invited_email: 'new@example.test' })).status).not.toBe(201);
    expect(count('tenant_invitations')).toBe(0);
    // Never activated, so it resolves nothing.
    expect(aliasStates()).toEqual(['pending']);
    expect(state.deliver).not.toHaveBeenCalled();
    expect(recorded().at(-1)).toEqual(['tenant_invitation.create', 'failure']);
  });

  it('keeps the invitation and answers its link when the mail cannot be delivered', async () => {
    for (const outcome of [
      () => state.deliver.mockResolvedValue({ delivery: 'permanent_failure' }),
      () => state.deliver.mockRejectedValue(new Error('notification_delivery_unavailable')),
    ]) {
      outcome();
      const created = await create({ invited_email: 'new@example.test' });
      expect(created).toMatchObject({ status: 201, body: { email_sent: false } });
      expect(created.body.invite_url).toContain(String(created.body.token));
    }
    expect(count('tenant_invitations')).toBe(2);
  });

  it('cancels with its marker, then disables its alias', async () => {
    const { id, token } = (await create()).body as { id: string; token: string };
    state.records = [];
    // At the deletion the alias still stands: it is disabled only once the row is gone.
    let atDeletion: string[] = [];
    beforeBatch('DELETE FROM tenant_invitations', () => (atDeletion = aliasStates()));
    expect(await cancel(id)).toEqual({ status: 200, body: { success: true } });
    expect(atDeletion).toEqual(['active']);
    expect(count('tenant_invitations')).toBe(0);
    expect(count('idempotency_records')).toBe(2);
    expect(await aliasState(token)).toBe('disabled');
    expect(recorded()).toEqual([
      ['tenant_invitation.cancel.requested', 'success'],
      ['tenant_invitation.cancel', 'success'],
    ]);
    // Neither the token nor the alias's digest is in a record; the token is not in the marker.
    const { digest } = await createLookupAliasIndex('invitation_token', token);
    expect(JSON.stringify(state.records)).not.toContain(token);
    expect(JSON.stringify(state.records)).not.toContain(digest);
    expect(
      JSON.stringify(store.db.prepare('SELECT * FROM idempotency_records').all())
    ).not.toContain(token);
    expect((await cancel(id)).status).toBe(404);
  });

  it('keeps the invitation and its alias when the cancellation cannot be recorded', async () => {
    const { id, token } = (await create()).body;
    state.refuseRecord = (record) => record.includes('intent-tenant-invitation-cancel');
    expect((await cancel(String(id))).status).not.toBe(200);
    expect(count('tenant_invitations')).toBe(1);
    expect(await aliasState(token)).toBe('active');
  });

  it('keeps the invitation and its alias when the marker of the cancellation cannot be written', async () => {
    const { id, token } = (await create()).body;
    breakMarkers();
    expect((await cancel(String(id))).status).not.toBe(200);
    expect(count('tenant_invitations')).toBe(1);
    expect(await aliasState(token)).toBe('active');
    expect(recorded().at(-1)).toEqual(['tenant_invitation.cancel', 'failure']);
  });

  it('keeps the invitation and its alias when the request ended before the deletion', async () => {
    const { id, token } = (await create()).body;
    // Nothing of the request runs after its intent: the Core database stops answering, and the
    // outcome cannot be recorded either.
    const { adapter } = store;
    const { batch, execute } = adapter;
    adapter.batch = adapter.execute = async () => {
      throw new Error('core_unavailable');
    };
    expect((await cancel(String(id))).status).not.toBe(200);
    Object.assign(adapter, { batch, execute });
    expect(recorded().at(-1)).toEqual(['tenant_invitation.cancel.requested', 'success']);

    expect(await reconcileLast()).toEqual({ settled: 1 });
    expect(count('tenant_invitations')).toBe(1);
    expect(await aliasState(token)).toBe('active');
    expect(recorded().at(-1)).toEqual(['tenant_invitation.cancel', 'failure']);
  });

  it('disables the alias of a cancelled invitation whose request ended before it did, once reconciled', async () => {
    const { id, token } = (await create()).body;
    lookupDown = true;
    expect((await cancel(String(id))).status).not.toBe(200);
    expect(count('tenant_invitations')).toBe(0);
    expect(await aliasState(token)).toBe('active');
    expect(recorded().at(-1)).toEqual(['tenant_invitation.cancel.requested', 'success']);

    lookupDown = false;
    expect(await reconcileLast()).toEqual({ settled: 1 });
    expect(await aliasState(token)).toBe('disabled');
    expect(recorded().at(-1)).toEqual(['tenant_invitation.cancel', 'success']);
  });

  it('records a cancellation another one got ahead of as not applied, with no marker', async () => {
    const id = String((await create()).body.id);
    const markers = () =>
      store.db.prepare("SELECT id FROM idempotency_records WHERE status = 'completed'").all();
    const before = markers();
    state.records = [];
    beforeBatch('DELETE FROM tenant_invitations', () =>
      store.db.exec('DELETE FROM tenant_invitations')
    );
    // The stand-in deletion commits on its own, before this one's batch begins.
    expect((await cancel(id)).status).toBe(404);
    expect(markers()).toEqual(before);
    expect(recorded().at(-1)).toEqual(['tenant_invitation.cancel', 'failure']);
  });

  it('lists the numbers as numbers when the driver returns strings, and never the token', async () => {
    const { body } = await create({ max_uses: -1 });
    const core = store.adapter;
    const query = core.query.bind(core);
    const queryOne = core.queryOne.bind(core);
    const strings = (row: unknown) =>
      row &&
      Object.fromEntries(
        Object.entries(row).map(([key, value]) => [
          key,
          typeof value === 'number' ? String(value) : value,
        ])
      );
    core.query = (async (sql: string, params?: unknown[]) =>
      (await query(sql, params)).map(strings)) as never;
    core.queryOne = (async (sql: string, params?: unknown[]) =>
      strings(await queryOne(sql, params))) as never;
    const listed = await call(listTenantInvitationsHandler as Handler, { id: 'tenant-a' });
    expect(listed.body).toMatchObject({
      total: 1,
      items: [{ id: body.id, max_uses: -1, use_count: 0, expires_at: body.expires_at }],
    });
    expect(JSON.stringify(listed.body)).not.toContain(String(body.token));
  });
});
