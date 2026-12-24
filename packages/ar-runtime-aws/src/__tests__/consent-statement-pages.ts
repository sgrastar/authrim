// What the admin console's consent statement pages do, over the HTTP runtime of a fresh
// environment, for the SQLite and the PostgreSQL test of it: each write with what it leaves in the
// Core and Admin databases, and the scheduled task that brings the changes to the account stores.
// Its own SQL runs on both engines. Not a test file itself.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { Env } from '@authrim/ar-lib-core';
import { runAwsAdminTaskTick } from '@authrim/ar-management/aws-admin-api';
import {
  sendAdminRequest,
  type AdminRequest,
  type PagesContext,
} from './service-flow-screen-pages';

type Json = Record<string, unknown>;
type Tick = () => ReturnType<typeof runAwsAdminTaskTick>;
export interface ConsentPagesContext extends PagesContext {
  /** One tick of the scheduled task, over the Admin API's own connections. */
  tick: Tick;
}

/** Ticks over one state store, as consecutive runs of the schedule share theirs. */
export function consentTaskTick(env: () => Env): Tick {
  const state = new Map<string, string>();
  const quiet = () => undefined;
  return () =>
    runAwsAdminTaskTick({
      env: env(),
      tenantId: 'default',
      state: {
        get: async (key) => state.get(key) ?? null,
        put: async (key, value) => {
          state.set(key, value);
        },
      },
      log: { info: quiet, warn: quiet, error: quiet },
    });
}

/** The jobs waiting for the scheduled task, and the generations the account stores hold. */
function projections(context: () => ConsentPagesContext, tenantId: string) {
  const row = (stateKey: string) =>
    context().core.queryOne<{
      status: string;
      definition_generation: number | string;
      closed_generation: number | string;
      lease_owner: string | null;
    }>(
      `SELECT status, epoch_or_version AS definition_generation,
              fencing_token AS closed_generation, lease_owner
         FROM core_coordination_state
        WHERE scope_id = ? AND namespace = 'schema_metadata' AND state_key = ?`,
      [tenantId, stateKey]
    );
  return {
    waiting: async (id: string) =>
      ((await row(`consent_projection:${id}`))?.lease_owner ?? null) === id,
    guard: async (id: string) => {
      const guard = await row(`statement_consent:${id}`);
      return (
        guard && {
          mode: guard.status,
          definition: Number(guard.definition_generation),
          closed: Number(guard.closed_generation),
        }
      );
    },
  };
}

/** The statements a tenant created through the API has from the start, published. */
export function testSeededConsentStatements(
  tenantId: string,
  context: () => ConsentPagesContext
): void {
  it('seeds a created tenant with published default consent statements', async () => {
    const rows = await context().core.query<{
      id: string;
      slug: string;
      status: string;
      is_current: number | string;
      content_hash: string | null;
    }>(
      `SELECT d.id, d.slug, v.status, v.is_current, v.content_hash
         FROM consent_statements d
         JOIN consent_statement_versions v ON v.tenant_id = d.tenant_id AND v.statement_id = d.id
        WHERE d.tenant_id = ?
        ORDER BY d.slug`,
      [tenantId]
    );
    expect(rows.map((row) => [row.slug, row.status, Number(row.is_current)])).toEqual([
      ['privacy-policy', 'active', 1],
      ['terms-of-service', 'active', 1],
    ]);
    for (const row of rows) expect(row.content_hash).toBeTruthy();

    const { waiting, guard } = projections(context, tenantId);
    for (const { id } of rows) expect(await waiting(id)).toBe(true);
    const result = await context().tick();
    expect(result['consent-projection']).toMatchObject({ failed: 0, skipped_for_time: false });
    expect(result['consent-projection'].error).toBeUndefined();
    for (const { id } of rows) {
      expect(await waiting(id)).toBe(false);
      expect(await guard(id)).toEqual({ mode: 'enforced', definition: 1, closed: 0 });
    }
  }, 60_000);
}

/** Registers the tests of the pages for one tenant; `context` is read when each test runs. */
export function testConsentStatementPages(
  tenantId: string,
  context: () => ConsentPagesContext
): void {
  const BASE = '/api/admin/consent-statements';
  const { waiting, guard } = projections(context, tenantId);

  async function send(
    path: string,
    init: Omit<AdminRequest, 'cookie' | 'tenantId'> = {},
    status = 200
  ): Promise<Json> {
    const { app, cookie } = context();
    const response = await sendAdminRequest(app, `${BASE}${path}`, { ...init, cookie, tenantId });
    expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(status);
    return response.body;
  }

  const receipts = async (idPrefix: string) =>
    (
      await context().admin.query<{ id: string }>(
        `SELECT id FROM admin_audit_log
          WHERE event_kind = 'receipt' AND tenant_id = ? AND id LIKE ?`,
        [tenantId, `${idPrefix}%`]
      )
    ).map((row) => row.id);

  /** Runs `call` and checks that it left one intent of the action code and that intent's outcome. */
  async function recorded<T>(code: string, call: () => Promise<T>): Promise<T> {
    const prefix = `admin-directory-intent-${code}-`;
    const before = new Set(await receipts(prefix));
    const result = await call();
    const added = (await receipts(prefix)).filter((id) => !before.has(id));
    expect(added, code).toHaveLength(1);
    const outcome = `admin-directory-outcome-${code}-${(added[0] ?? '').slice(prefix.length)}`;
    expect(await receipts(outcome), code).toEqual([outcome]);
    return result;
  }

  const projectOnce = async () => {
    const result = await context().tick();
    expect(result['consent-projection'].error).toBeUndefined();
    expect(result['consent-projection'].failed).toBe(0);
  };

  let id = '';
  let versionId = '';

  it('creates a statement with a version and its texts', async () => {
    const statement = await recorded('consent-statement-created', () =>
      send(
        '',
        {
          body: {
            slug: 'newsletter',
            category: 'marketing',
            legal_basis: 'consent',
            processing_purpose: 'News',
            display_order: 3,
            record_retention_days: 30,
            withdrawal_impact: 'No news',
            reconsent_interval_days: 365,
          },
        },
        201
      )
    );
    expect(statement).toMatchObject({ slug: 'newsletter', tenant_id: tenantId, is_active: 1 });
    id = String(statement.id);
    await send('', { body: { slug: 'newsletter' } }, 409);

    const version = await recorded('consent-statement-version-created', () =>
      send(`/${id}/versions`, { body: { version: '20260101', effective_at: 1_000 } }, 201)
    );
    expect(version).toMatchObject({ statement_id: id, status: 'draft', is_current: 0 });
    versionId = String(version.id);
    await send(
      `/${randomUUID()}/versions`,
      { body: { version: '20260101', effective_at: 1_000 } },
      404
    );

    const path = `/${id}/versions/${versionId}`;
    expect(
      await recorded('consent-statement-version-updated', () =>
        send(path, {
          method: 'PUT',
          body: {
            version: '20260102',
            content_type: 'inline',
            effective_at: 2_000,
            effective_until: 3_000,
          },
        })
      )
    ).toMatchObject({ version: '20260102', content_type: 'inline', effective_until: 3_000 });
    for (const language of ['en', 'ja'])
      await recorded('consent-statement-localization-saved', () =>
        send(`${path}/localizations/${language}`, {
          method: 'PUT',
          body: { title: `News ${language}`, description: 'We send you news', inline_content: 'x' },
        })
      );
    await recorded('consent-statement-localization-deleted', () =>
      send(`${path}/localizations/ja`, { method: 'DELETE' })
    );
    expect((await send(`${path}/localizations`)).localizations).toEqual([
      expect.objectContaining({ language: 'en', title: 'News en' }),
    ]);
  }, 60_000);

  it('publishes it, and the scheduled task brings it to the account store', async () => {
    const path = `/${id}/versions/${versionId}`;
    expect(
      await recorded('consent-statement-version-activated', () =>
        send(`${path}/activate`, { method: 'POST', body: {} })
      )
    ).toMatchObject({ status: 'active', is_current: 1, version: '20260102' });
    expect(await waiting(id)).toBe(true);
    expect(await guard(id)).toBeNull();
    await projectOnce();
    expect(await waiting(id)).toBe(false);
    expect(await guard(id)).toEqual({ mode: 'enforced', definition: 1, closed: 0 });

    // A published version is fixed.
    await send(path, { method: 'PUT', body: { content_type: 'url' } }, 400);
    await send(path, { method: 'DELETE' }, 400);
    await send(`${path}/localizations/en`, { method: 'DELETE' }, 409);
  }, 60_000);

  it('updates every field, and the finished job is used again', async () => {
    const updated = await recorded('consent-statement-updated', () =>
      send(`/${id}`, {
        method: 'PUT',
        body: {
          slug: 'news',
          category: 'custom',
          legal_basis: 'legitimate_interest',
          processing_purpose: 'News and offers',
          display_order: 4,
          is_active: true,
          record_retention_days: null,
          withdrawal_allowed: false,
          withdrawal_impact: 'None',
          reconsent_interval_days: null,
        },
      })
    );
    expect(updated).toMatchObject({
      slug: 'news',
      display_order: 4,
      withdrawal_allowed: 0,
      definition_generation: 2,
    });
    expect(await waiting(id)).toBe(true);
    await projectOnce();
    expect(await waiting(id)).toBe(false);
    expect(await guard(id)).toEqual({ mode: 'enforced', definition: 2, closed: 0 });
  }, 60_000);

  it('replaces the published version, and deletes a draft', async () => {
    const draft = async (version: string) =>
      String((await send(`/${id}/versions`, { body: { version, effective_at: 1 } }, 201)).id);
    const next = await draft('20260201');
    await send(`/${id}/versions/${next}/activate`, { method: 'POST', body: {} }, 400);
    await send(`/${id}/versions/${next}/localizations/en`, {
      method: 'PUT',
      body: { title: 'News', description: 'News and offers' },
    });
    await send(`/${id}/versions/${next}/activate`, { method: 'POST', body: { reconsent: false } });
    const versions = (await send(`/${id}/versions`)).versions as Json[];
    expect(new Map(versions.map((version) => [version.id, version.status]))).toEqual(
      new Map([
        [next, 'active'],
        [versionId, 'archived'],
      ])
    );
    const unused = await draft('20260301');
    expect(
      await recorded('consent-statement-version-deleted', () =>
        send(`/${id}/versions/${unused}`, { method: 'DELETE' })
      )
    ).toEqual({ success: true });
    await send(`/${id}/versions/${unused}`, { method: 'DELETE' }, 404);
  }, 60_000);

  it('retires it, and the account store refuses it from the next tick', async () => {
    expect(
      await recorded('consent-statement-retired', () => send(`/${id}`, { method: 'DELETE' }))
    ).toEqual({ success: true, disposition: 'retired' });
    expect(await send(`/${id}`, { method: 'DELETE' })).toEqual({
      success: true,
      disposition: 'retired',
    });
    await send(`/${id}`, { method: 'PUT', body: { is_active: true } }, 409);
    await projectOnce();
    expect(await waiting(id)).toBe(false);
    expect(await guard(id)).toEqual({ mode: 'closed', definition: 4, closed: 1 });
  }, 60_000);

  it('deletes a draft that was never active, with its versions', async () => {
    const statement = await send('', { body: { slug: 'never-used' } }, 201);
    const unused = String(statement.id);
    await send(`/${unused}/versions`, { body: { version: '20260101', effective_at: 1 } }, 201);
    // The API makes a statement active; one stored inactive from the start is such a draft.
    await context().core.execute(
      'UPDATE consent_statements SET is_active = 0 WHERE tenant_id = ? AND id = ?',
      [tenantId, unused]
    );
    expect(
      await recorded('consent-statement-deleted', () => send(`/${unused}`, { method: 'DELETE' }))
    ).toEqual({ success: true, disposition: 'deleted' });
    await send(`/${unused}`, {}, 404);
    expect(
      await context().core.query(
        'SELECT id FROM consent_statement_versions WHERE tenant_id = ? AND statement_id = ?',
        [tenantId, unused]
      )
    ).toEqual([]);
  }, 60_000);
}
