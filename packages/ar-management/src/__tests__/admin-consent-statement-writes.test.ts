// The consent statement writes of the Admin API over real SQLite Core databases: what each one
// records, and what it answers when the row it writes is gone, changed or already written. The
// audit record itself is another database's and is replaced; the intent and outcome protocol runs
// end to end in ar-runtime-aws admin-fresh-http.consent-statements.integration.test.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core';
import { holdBatchRowExpectations } from './helpers/batch-row-expectations';
import { openCoreStore } from './helpers/core-schema-sqlite';

const state = vi.hoisted(() => ({
  core: null as DatabaseAdapter | null,
  audit: vi.fn(),
  audited: vi.fn(),
  registryStores: vi.fn(),
}));
vi.mock('@authrim/ar-lib-core', async (original) => ({
  ...(await original<typeof import('@authrim/ar-lib-core')>()),
  getTenantIdFromContext: () => 'tenant-a',
  createAuthContextFromHono: () => ({ coreAdapter: state.core }),
  getLogger: () => ({ module: () => ({ info: vi.fn(), error: vi.fn() }) }),
}));
vi.mock('../admin-operation-audit', () => ({ recordAdminOperationAudit: state.audit }));
vi.mock('../admin-directory-audited-mutation', async (original) => ({
  ...(await original<typeof import('../admin-directory-audited-mutation')>()),
  runAdminDirectoryAuditedWrite: state.audited,
}));
vi.mock('../rbac-account-stores', async (original) => ({
  ...(await original<typeof import('../rbac-account-stores')>()),
  tenantRBACStores: state.registryStores,
}));

import type { AdminDirectoryWriteInput } from '../admin-directory-audited-mutation';
import {
  adminConsentLocalizationDeleteHandler,
  adminConsentLocalizationUpsertHandler,
  adminConsentStatementCreateHandler,
  adminConsentStatementDeleteHandler,
  adminConsentStatementUpdateHandler,
  adminConsentVersionActivateHandler,
  adminConsentVersionCreateHandler,
  adminConsentVersionDeleteHandler,
  adminConsentVersionUpdateHandler,
} from '../admin-consent-statements';

type Store = ReturnType<typeof openCoreStore>;
type Handler = (c: never) => Promise<Response>;
interface Recorded {
  action: string;
  resourceId: string;
  metadata: Record<string, unknown>;
  applied: boolean;
}

const opened: Store[] = [];
let store: Store;
let env: Record<string, unknown>;
let recorded: Recorded[];

function open(): Store {
  const next = openCoreStore();
  opened.push(next);
  return next;
}

async function call(
  handler: Handler,
  params: Record<string, string>,
  body: unknown = {}
): Promise<{ status: number; body: Record<string, unknown> }> {
  const response = await handler({
    req: { param: (name: string) => params[name], json: async () => body },
    env,
    json: (value: unknown, status = 200) => Response.json(value, { status }),
  } as never);
  return { status: response.status, body: await response.json<Record<string, unknown>>() };
}

/** Runs `change` just before the next batch, as a write that got there first. */
function before(change: () => void): void {
  const { adapter } = store;
  const batch = adapter.batch;
  adapter.batch = async (statements: PreparedStatement[]) => {
    adapter.batch = batch;
    change();
    return batch(statements);
  };
}

const jobs = () =>
  store.adapter.query(
    `SELECT lease_owner, status, epoch_or_version FROM core_coordination_state
      WHERE scope_id = 'tenant-a' AND namespace = 'schema_metadata' AND lease_owner IS NOT NULL`
  );
const statement = () =>
  store.adapter.queryOne("SELECT * FROM consent_statements WHERE id = 'terms'");

const STATEMENT = { id: 'terms' };
const VERSION = { sid: 'terms', vid: 'draft', lang: 'en' };
const TEXT = { title: 'Terms', description: 'What you agree to' };

afterEach(() => {
  for (const { db } of opened.splice(0)) db.close();
});

// The two ways a deployment records these writes: after the change (Cloudflare, whose adapter
// notices a row count only after its commit), and between an intent and an outcome (AWS).
describe.each([
  ['recorded after the change', undefined, 'after_commit'],
  ['recorded with an intent', 'enabled', 'rolled_back'],
] as const)('consent statement writes, %s', (_name, coCommit, mismatch) => {
  beforeEach(() => {
    vi.resetAllMocks();
    store = open();
    holdBatchRowExpectations(store, mismatch);
    state.core = store.adapter;
    state.registryStores.mockResolvedValue({ accounts: [store.adapter] });
    env = coCommit ? { ADMIN_DIRECTORY_AUDIT_CO_COMMIT: coCommit } : {};
    recorded = [];
    state.audit.mockImplementation(async (_c: unknown, input: Omit<Recorded, 'applied'>) => {
      const { action, resourceId, metadata } = input;
      recorded.push({ action, resourceId, metadata, applied: true });
    });
    state.audited.mockImplementation(
      async (_c: unknown, input: AdminDirectoryWriteInput<boolean>) => {
        const result = await input.change(() => ({
          id: 'marker',
          statement: { sql: 'SELECT 1', params: [] },
        }));
        recorded.push({
          action: input.action,
          resourceId: input.resourceId,
          metadata: input.intentMetadata ?? {},
          applied: result.applied,
        });
        return result.value;
      }
    );
    store.db.exec(`
      INSERT INTO consent_statements (id, tenant_id, slug, created_at, updated_at)
        VALUES ('terms', 'tenant-a', 'terms', 1, 1);
      INSERT INTO consent_statement_versions
        (id, tenant_id, statement_id, version, effective_at, status, localizations_json, created_at, updated_at)
        VALUES ('draft', 'tenant-a', 'terms', '20260101', 1, 'draft', '{}', 1, 1);`);
  });

  const failedAttempt = (action: string): unknown[] =>
    coCommit ? [expect.objectContaining({ action, applied: false })] : [];

  it('records each write once, under its own action', async () => {
    const created = await call(adminConsentStatementCreateHandler, {}, { slug: 'privacy' });
    expect(created).toMatchObject({ status: 201, body: { slug: 'privacy', is_active: 1 } });
    const updated = await call(adminConsentStatementUpdateHandler, STATEMENT, {
      category: 'terms_of_service',
      is_active: false,
    });
    expect(updated).toMatchObject({
      status: 200,
      body: { category: 'terms_of_service', is_active: 0, closed_generation: 1 },
    });
    const version = await call(
      adminConsentVersionCreateHandler,
      { sid: 'terms' },
      { version: '20260202', effective_at: 5 }
    );
    expect(version).toMatchObject({ status: 201, body: { status: 'draft' } });
    expect(
      await call(adminConsentVersionUpdateHandler, VERSION, { content_type: 'inline' })
    ).toMatchObject({ status: 200, body: { content_type: 'inline' } });
    expect(await call(adminConsentLocalizationUpsertHandler, VERSION, TEXT)).toMatchObject({
      status: 200,
      body: { title: 'Terms', language: 'en', version_id: 'draft' },
    });
    expect(
      await call(adminConsentLocalizationUpsertHandler, { ...VERSION, lang: 'ja' }, TEXT)
    ).toMatchObject({ status: 200 });
    expect(await call(adminConsentLocalizationDeleteHandler, { ...VERSION, lang: 'ja' })).toEqual({
      status: 200,
      body: { success: true },
    });
    expect(await call(adminConsentVersionActivateHandler, VERSION)).toMatchObject({
      status: 200,
      body: { status: 'active', is_current: 1 },
    });
    const newVersion = String(version.body.id);
    expect(await call(adminConsentVersionDeleteHandler, { sid: 'terms', vid: newVersion })).toEqual(
      { status: 200, body: { success: true } }
    );
    expect(await call(adminConsentStatementDeleteHandler, STATEMENT)).toEqual({
      status: 200,
      body: { success: true, disposition: 'retired' },
    });

    expect(recorded).toEqual(
      [
        ['consent_statement.created', created.body.id, { slug: 'privacy' }],
        ['consent_statement.updated', 'terms', { fields: ['category', 'is_active'] }],
        [
          'consent_statement_version.created',
          newVersion,
          { statement_id: 'terms', version: '20260202' },
        ],
        [
          'consent_statement_version.updated',
          'draft',
          { statement_id: 'terms', fields: ['content_type'] },
        ],
        [
          'consent_statement_localization.saved',
          'draft',
          { statement_id: 'terms', language: 'en' },
        ],
        [
          'consent_statement_localization.saved',
          'draft',
          { statement_id: 'terms', language: 'ja' },
        ],
        [
          'consent_statement_localization.deleted',
          'draft',
          { statement_id: 'terms', language: 'ja' },
        ],
        [
          'consent_statement_version.activated',
          'draft',
          { statement_id: 'terms', reconsent: true },
        ],
        ['consent_statement_version.deleted', newVersion, { statement_id: 'terms' }],
        ['consent_statement.retired', 'terms', { slug: 'terms' }],
      ].map(([action, resourceId, metadata]) => ({ action, resourceId, metadata, applied: true }))
    );
  });

  it('fails, and says so, when the record cannot be written', async () => {
    state.audit.mockRejectedValue(new Error('audit_log_write_failed'));
    state.audited.mockRejectedValue(new Error('admin_audit_write_failed'));
    expect((await call(adminConsentStatementCreateHandler, {}, { slug: 'new' })).status).toBe(500);
    expect((await call(adminConsentLocalizationUpsertHandler, VERSION, TEXT)).status).toBe(500);
    expect((await call(adminConsentVersionDeleteHandler, VERSION)).status).toBe(500);
  });

  it('answers 404 to a version of a statement the tenant does not have, and writes none', async () => {
    store.db.exec(`
      INSERT INTO tenants (id, tenant_code, tenant_key, name, created_at, updated_at)
        VALUES ('tenant-b', 'b', 'b', 'B', 1, 1);
      INSERT INTO consent_statements (id, tenant_id, slug, created_at, updated_at)
        VALUES ('other', 'tenant-b', 'terms', 1, 1);`);
    for (const sid of ['other', 'missing']) {
      expect(
        await call(
          adminConsentVersionCreateHandler,
          { sid },
          { version: '20260202', effective_at: 5 }
        )
      ).toEqual({
        status: 404,
        body: { error: 'not_found', error_description: 'Statement not found' },
      });
    }
    expect(
      await store.adapter.query(
        "SELECT id FROM consent_statement_versions WHERE tenant_id = 'tenant-a'"
      )
    ).toHaveLength(1);
    expect(recorded).toEqual([]);
  });

  it('answers 404 to an update of a statement deleted meanwhile', async () => {
    before(() => store.db.exec("DELETE FROM consent_statements WHERE id = 'terms'"));
    expect(
      await call(adminConsentStatementUpdateHandler, STATEMENT, { category: 'custom' })
    ).toMatchObject({ status: 404, body: { error: 'not_found' } });
    expect(recorded).toEqual(failedAttempt('consent_statement.updated'));
    expect(await jobs()).toEqual([]);
  });

  it('answers a repeated retirement the same, without recording or counting it again', async () => {
    await call(adminConsentStatementDeleteHandler, STATEMENT);
    const retired = await statement();
    recorded.length = 0;
    expect(await call(adminConsentStatementDeleteHandler, STATEMENT)).toEqual({
      status: 200,
      body: { success: true, disposition: 'retired' },
    });
    expect(await statement()).toEqual(retired);
    expect(recorded).toEqual(failedAttempt('consent_statement.retired'));
  });

  it('answers 404 to a retirement of a statement deleted meanwhile', async () => {
    before(() => store.db.exec("DELETE FROM consent_statements WHERE id = 'terms'"));
    expect((await call(adminConsentStatementDeleteHandler, STATEMENT)).status).toBe(404);
    expect(recorded).toEqual(failedAttempt('consent_statement.retired'));
  });

  it('deletes a draft that was never active and records it as deleted', async () => {
    store.db.exec("UPDATE consent_statements SET is_active = 0 WHERE id = 'terms'");
    expect(await call(adminConsentStatementDeleteHandler, STATEMENT)).toEqual({
      status: 200,
      body: { success: true, disposition: 'deleted' },
    });
    expect(await statement()).toBeNull();
    expect(recorded).toEqual([
      {
        action: 'consent_statement.deleted',
        resourceId: 'terms',
        metadata: { slug: 'terms' },
        applied: true,
      },
    ]);
  });

  it('retires a draft that was published while it was being deleted', async () => {
    store.db.exec("UPDATE consent_statements SET is_active = 0 WHERE id = 'terms'");
    before(() =>
      store.db.exec('UPDATE consent_statements SET is_active = 1, definition_generation = 1')
    );
    expect(await call(adminConsentStatementDeleteHandler, STATEMENT)).toEqual({
      status: 200,
      body: { success: true, disposition: 'retired' },
    });
    expect(
      await store.adapter.query(
        "SELECT id FROM consent_statement_versions WHERE tenant_id = 'tenant-a'"
      )
    ).toHaveLength(1);
    expect(recorded).toEqual([
      ...failedAttempt('consent_statement.deleted'),
      expect.objectContaining({ action: 'consent_statement.retired', applied: true }),
    ]);
  });

  it.each([
    [
      'update',
      adminConsentVersionUpdateHandler,
      'consent_statement_version.updated',
      'Only draft versions can be edited',
    ],
    [
      'delete',
      adminConsentVersionDeleteHandler,
      'consent_statement_version.deleted',
      'Only draft versions can be deleted',
    ],
  ])(
    'answers a version %s that came too late from the version as it is now',
    async (_write, handler, action, refusal) => {
      before(() =>
        store.db.exec("UPDATE consent_statement_versions SET status = 'active' WHERE id = 'draft'")
      );
      expect(await call(handler, VERSION, { content_type: 'inline' })).toEqual({
        status: 400,
        body: { error: 'invalid_request', error_description: refusal },
      });
      store.db.exec("UPDATE consent_statement_versions SET status = 'draft' WHERE id = 'draft'");
      before(() => store.db.exec("DELETE FROM consent_statement_versions WHERE id = 'draft'"));
      expect(await call(handler, VERSION, { content_type: 'inline' })).toEqual({
        status: 404,
        body: { error: 'not_found', error_description: 'Version not found' },
      });
      expect(recorded).toEqual([...failedAttempt(action), ...failedAttempt(action)]);
    }
  );

  it('answers 409 to a publish whose version was edited meanwhile, and changes nothing', async () => {
    await call(adminConsentLocalizationUpsertHandler, VERSION, TEXT);
    recorded.length = 0;
    const was = await statement();
    before(() =>
      store.db.exec('UPDATE consent_statement_versions SET updated_at = updated_at + 1')
    );
    expect(await call(adminConsentVersionActivateHandler, VERSION)).toMatchObject({
      status: 409,
      body: { error: 'document_changed' },
    });
    expect(await statement()).toEqual(was);
    expect(await jobs()).toEqual([]);
    expect(recorded).toEqual(failedAttempt('consent_statement_version.activated'));
  });

  it('saves a text again over another edit, and refuses it once the version is published', async () => {
    before(() =>
      store.db.exec(
        `UPDATE consent_statement_versions SET updated_at = updated_at + 1,
           localizations_json = '{"ja":{"id":"l","title":"Kept","description":"Kept"}}'`
      )
    );
    expect((await call(adminConsentLocalizationUpsertHandler, VERSION, TEXT)).status).toBe(200);
    const row = await store.adapter.queryOne<{ localizations_json: string }>(
      "SELECT localizations_json FROM consent_statement_versions WHERE id = 'draft'"
    );
    expect(Object.keys(JSON.parse(row?.localizations_json ?? '{}') as object).sort()).toEqual([
      'en',
      'ja',
    ]);
    expect(recorded).toEqual([
      ...failedAttempt('consent_statement_localization.saved'),
      expect.objectContaining({ action: 'consent_statement_localization.saved', applied: true }),
    ]);
    before(() => store.db.exec("UPDATE consent_statement_versions SET status = 'active'"));
    expect((await call(adminConsentLocalizationDeleteHandler, VERSION)).status).toBe(409);
  });
});

describe('the databases a draft is checked against before it is deleted', () => {
  const port = (sources: () => unknown) => ({ activeSources: vi.fn(async () => sources()) });
  const source = (of: Store, bindingRef: string) => ({
    dataRole: 'tenant_core/users',
    bindingRef,
    store: of.adapter,
  });

  beforeEach(() => {
    vi.resetAllMocks();
    store = open();
    holdBatchRowExpectations(store, 'rolled_back');
    state.core = store.adapter;
    env = {};
    store.db.exec(
      `INSERT INTO consent_statements (id, tenant_id, slug, is_active, created_at, updated_at)
         VALUES ('terms', 'tenant-a', 'terms', 0, 1, 1)`
    );
  });

  it("takes the runtime's account stores where it names them, not the registry", async () => {
    env.ACCOUNT_STORES = port(() => [source(store, 'CORE')]);
    expect((await call(adminConsentStatementDeleteHandler, STATEMENT)).body).toEqual({
      success: true,
      disposition: 'deleted',
    });
    expect(state.registryStores).not.toHaveBeenCalled();
  });

  it('keeps a draft that one of them refers to', async () => {
    const account = open();
    account.db.exec(
      `PRAGMA foreign_keys = OFF;
       INSERT INTO user_consent_records
         (id, tenant_id, user_id, statement_id, version_id, version, status, created_at, updated_at)
         VALUES ('r', 'tenant-a', 'u', 'terms', 'v', '20260101', 'denied', 1, 1)`
    );
    env.ACCOUNT_STORES = port(() => [source(store, 'CORE'), source(account, 'OTHER')]);
    expect((await call(adminConsentStatementDeleteHandler, STATEMENT)).body).toEqual({
      success: true,
      disposition: 'retired',
    });
    expect(await statement()).toMatchObject({ id: 'terms', is_active: 0 });
  });

  it.each([
    ['no store', () => []],
    ['no list', () => null],
    ['a store of another kind', () => [{ ...source(store, 'CORE'), dataRole: 'tenant_pii' }]],
    ['a store without a database', () => [{ ...source(store, 'CORE'), store: null }]],
    [
      'a failure',
      () => {
        throw new Error('unavailable');
      },
    ],
  ])('neither deletes nor retires when the runtime answers %s', async (_name, answer) => {
    env.ACCOUNT_STORES = port(answer);
    const was = await statement();
    expect((await call(adminConsentStatementDeleteHandler, STATEMENT)).status).toBe(500);
    expect(await statement()).toEqual(was);
  });

  it('neither deletes nor retires when the registry names no store', async () => {
    state.registryStores.mockResolvedValue({ accounts: [] });
    const was = await statement();
    expect((await call(adminConsentStatementDeleteHandler, STATEMENT)).status).toBe(500);
    expect(await statement()).toEqual(was);
  });
});
