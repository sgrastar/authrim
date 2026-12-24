// What the admin console's service flow and screen pages do, over the HTTP runtime of a fresh
// environment, for the SQLite and the PostgreSQL test of it: signing in the first administrator,
// and the pages' own requests with what each leaves in the Core and Admin databases. Its own SQL
// runs on both engines. Not a test file itself.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import type { DatabaseAdapter } from '@authrim/ar-lib-core/db/adapter';
import { passkeyLoginFlowDefinition } from '../tenant/passkey-login-flow-definition';
import type { createAwsSamlRuntime } from '../http-runtime';
import { createSoftwarePasskey } from './software-passkey';

export const ADMIN_ORIGIN = 'https://admin.example.test';
export const ORIGIN_VERIFY = 'V'.repeat(43);
const FIRST_ADMIN = 'first-admin';
const SETUP_TOKEN = 'setup-token-0123456789abcdefghijklmnopqrstuv';

type App = ReturnType<typeof createAwsSamlRuntime>['app'];
type Json = Record<string, unknown>;

export interface AdminRequest {
  method?: string;
  body?: unknown;
  cookie?: string;
  tenantId?: string;
  headers?: Record<string, string>;
}

/** One request as the console's browser sends it, through CloudFront. */
export async function sendAdminRequest(app: App, path: string, init: AdminRequest = {}) {
  const method = init.method ?? (init.body === undefined ? 'GET' : 'POST');
  const response = await app.fetch(
    new Request(`${ADMIN_ORIGIN}${path}`, {
      method,
      headers: {
        accept: 'application/json',
        'x-authrim-origin-verify': ORIGIN_VERIFY,
        'cloudfront-viewer-address': '198.51.100.10:46532',
        'x-tenant-id': init.tenantId ?? 'default',
        ...(method === 'GET' ? {} : { origin: ADMIN_ORIGIN }),
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
        ...(init.cookie ? { cookie: init.cookie } : {}),
        ...init.headers,
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
    { requestContext: { http: { sourceIp: '130.176.0.1' } } }
  );
  const text = await response.text();
  let body: Json = {};
  try {
    body = text ? (JSON.parse(text) as Json) : {};
  } catch {
    body = { text };
  }
  return { status: response.status, body, headers: response.headers };
}

/**
 * Makes the first administrator (`admin`: the Admin database, as its owner), enrols its passkey on
 * `setup` and signs it in on `target`: the session cookie.
 */
export async function enrolAndSignInFirstAdmin(input: {
  admin: DatabaseAdapter;
  setup: App;
  target: App;
}): Promise<string> {
  const now = Date.now();
  await input.admin.execute(
    `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
     VALUES (?, 'default', 'first@example.test', 'First', 1, 'active', ?, ?)`,
    [FIRST_ADMIN, now, now]
  );
  await input.admin.execute(
    `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
     VALUES ('assignment-first', 'default', ?, 'role_ar_super_admin', 'global', NULL, ?)`,
    [FIRST_ADMIN, now]
  );
  await input.admin.execute(
    `INSERT INTO admin_setup_tokens (id, tenant_id, admin_user_id, status, expires_at, created_at, created_by)
     VALUES (?, 'default', ?, 'pending', ?, ?, 'initial_setup')`,
    [SETUP_TOKEN, FIRST_ADMIN, now + 600_000, now]
  );
  const passkey = await createSoftwarePasskey(ADMIN_ORIGIN);
  const options = await sendAdminRequest(input.setup, '/api/admin/setup-token/passkey/options', {
    body: { token: SETUP_TOKEN, rp_id: new URL(ADMIN_ORIGIN).hostname },
  });
  const registration = options.body.options as { challenge: string; user: { id: string } };
  const completed = await sendAdminRequest(input.setup, '/api/admin/setup-token/passkey/complete', {
    body: {
      token: SETUP_TOKEN,
      challenge_id: options.body.challenge_id,
      passkey_response: await passkey.register(registration.challenge),
      origin: ADMIN_ORIGIN,
    },
  });
  expect(completed.status, JSON.stringify(completed.body)).toBe(200);
  const signIn = await sendAdminRequest(input.target, '/api/admin/auth/passkey/options', {
    body: {},
  });
  const verified = await sendAdminRequest(input.target, '/api/admin/auth/passkey/verify', {
    body: {
      challengeId: signIn.body.challengeId,
      credential: await passkey.assert(
        (signIn.body.options as { challenge: string }).challenge,
        registration.user.id
      ),
    },
  });
  expect(verified.status, JSON.stringify(verified.body)).toBe(200);
  const cookie = /authrim_admin_session=[^;]+/u.exec(verified.headers.get('set-cookie') ?? '')?.[0];
  if (!cookie) throw new Error('admin_session_cookie_missing');
  return cookie;
}

export interface PagesContext {
  app: App;
  cookie: string;
  /** The two databases as their owner: what the requests left there. */
  admin: DatabaseAdapter;
  core: DatabaseAdapter;
}

/** Registers the tests of both pages for one tenant; `context` is read when each test runs. */
export function testServiceFlowAndScreenPages(tenantId: string, context: () => PagesContext): void {
  const send = (path: string, init: Omit<AdminRequest, 'cookie' | 'tenantId'> = {}) =>
    sendAdminRequest(context().app, path, { ...init, cookie: context().cookie, tenantId });

  /** A request that must answer `status`: its body. */
  async function ok(path: string, init: Parameters<typeof send>[1] = {}, status = 200) {
    const response = await send(path, init);
    expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(status);
    return response.body;
  }

  /**
   * How many successful audit records this administrator's `action` on the resource has, as the
   * audit page lists them (what the Admin database holds in clear is a receipt without them).
   */
  async function audited(action: string, resourceType: string, resourceId: string) {
    const { items } = await ok('/api/admin/admin-audit-log?limit=100');
    return (items as Json[]).filter(
      (item) =>
        item.admin_user_id === FIRST_ADMIN &&
        item.action === action &&
        item.resource_type === resourceType &&
        item.resource_id === resourceId &&
        item.result === 'success'
    ).length;
  }

  const receipts = async (idPrefix: string) =>
    (
      await context().admin.query<{ id: string }>(
        `SELECT id FROM admin_audit_log
          WHERE event_kind = 'receipt' AND tenant_id = ? AND id LIKE ?`,
        [tenantId, `${idPrefix}%`]
      )
    ).map((row) => row.id);

  /**
   * Runs `call` and checks that it left one intent record of the action code, and the outcome
   * record that carries the same UUID.
   */
  async function recorded<T>(code: string, call: () => Promise<T>): Promise<T> {
    const intentPrefix = `admin-directory-intent-${code}-`;
    const before = new Set(await receipts(intentPrefix));
    const result = await call();
    const added = (await receipts(intentPrefix)).filter((id) => !before.has(id));
    expect(added, code).toHaveLength(1);
    const uuid = (added[0] ?? '').slice(intentPrefix.length);
    const outcome = `admin-directory-outcome-${code}-${uuid}`;
    expect(await receipts(outcome), code).toEqual([outcome]);
    return result;
  }

  const flowRow = (id: string) =>
    context().core.queryOne<{
      display_name: string;
      status: string;
      is_builtin: number | string;
      published_version_id: string | null;
    }>(
      `SELECT display_name, status, is_builtin, published_version_id FROM flows
        WHERE tenant_id = ? AND id = ?`,
      [tenantId, id]
    );
  // One the environment signs in with: assigning any other to a tenant that can is refused.
  const { editor } = passkeyLoginFlowDefinition();
  let flowId = '';

  it('creates, reads, updates and publishes a flow', async () => {
    const created = await ok(
      '/api/admin/flows',
      { body: { kind: 'login', display_name: 'Staff sign-in', editor } },
      201
    );
    flowId = (created.flow as { id: string }).id;
    const path = `/api/admin/flows/${flowId}`;
    expect((await ok(path)).flow).toMatchObject({
      id: flowId,
      display_name: 'Staff sign-in',
      status: 'draft',
      editor,
    });
    await recorded('flow-update', () =>
      ok(path, { method: 'PATCH', body: { display_name: 'Staff sign-in 2', editor } })
    );
    // Every other property the update takes, each a column of its own.
    await ok(path, {
      method: 'PATCH',
      body: { slug: 'staff-sign-in', description: 'Staff', template_id: null, kind: 'login' },
    });
    await recorded('flow-publish', () => ok(`${path}/publish`, { method: 'POST' }));

    const row = await flowRow(flowId);
    expect(row).toMatchObject({ display_name: 'Staff sign-in 2', status: 'published' });
    const version = await context().core.queryOne<{ id: string }>(
      'SELECT id FROM flow_versions WHERE tenant_id = ? AND flow_id = ?',
      [tenantId, flowId]
    );
    expect(row?.published_version_id).toBe(version?.id);
    expect(await audited('flow_create', 'flow', flowId)).toBe(1);
    expect(await audited('flow_update', 'flow', flowId)).toBe(2);
    expect(await audited('flow_publish', 'flow', flowId)).toBe(1);
  }, 60_000);

  it('protects a flow from changes and takes the protection off again', async () => {
    const path = `/api/admin/flows/${flowId}`;
    const protect = (readOnly: boolean) =>
      ok(`${path}/protection`, { method: 'PATCH', body: { read_only: readOnly } });
    expect(await protect(true)).toEqual({ read_only: true });
    expect(Number((await flowRow(flowId))?.is_builtin)).toBe(1);
    await ok(path, { method: 'PATCH', body: { display_name: 'Refused', editor } }, 403);
    expect(await protect(false)).toEqual({ read_only: false });
    expect(await flowRow(flowId)).toMatchObject({ display_name: 'Staff sign-in 2' });
    expect(Number((await flowRow(flowId))?.is_builtin)).toBe(0);
    expect(await audited('flow_protection_change', 'flow', flowId)).toBe(2);
  }, 60_000);

  it('assigns the flow to the tenant in place of the one it had', async () => {
    const assign = () =>
      ok('/api/admin/flow-assignments', {
        method: 'PUT',
        body: { target_type: 'tenant', flow_kind: 'login', flow_id: flowId, enabled: true },
      });
    // Twice: the second one replaces a row the first one wrote.
    await assign();
    await recorded('flow-assignment-upsert', assign);
    const { assignments } = await ok('/api/admin/flow-assignments');
    expect(
      (assignments as Json[]).filter(
        (row) => row.target_type === 'tenant' && row.flow_kind === 'login'
      )
    ).toEqual([expect.objectContaining({ flow_id: flowId })]);
    expect(await audited('flow_assignment_upsert', 'flow', flowId)).toBe(2);
  }, 60_000);

  it("saves a client's own service flow, first and again, and refuses a stale save", async () => {
    const created = await ok(
      '/api/admin/clients',
      {
        body: {
          client_name: 'Service flow client',
          redirect_uris: ['https://rp.example.test/callback'],
          grant_types: ['authorization_code'],
          token_endpoint_auth_method: 'client_secret_basic',
          enabled: false,
        },
        headers: { 'idempotency-key': randomUUID() },
      },
      201
    );
    const clientId = (created.client as { client_id: string }).client_id;
    const path = `/api/admin/clients/${clientId}/service-flow`;
    const read = async () =>
      (await ok(path)).service_flow as { version_id: string | null; editor: unknown } | null;
    const save = (expected: string | null, status = 200) =>
      ok(path, { method: 'PUT', body: { editor, expected_version_id: expected } }, status);

    expect((await read())?.version_id ?? null).toBeNull();
    await save(null);
    const first = (await read())?.version_id ?? null;
    expect(first).toEqual(expect.any(String));
    await recorded('rp-service-flow-save', () => save(first));
    const second = await read();
    expect(second?.editor).toEqual(editor);
    expect(second?.version_id).not.toBe(first);
    await save(first, 409);
    expect((await read())?.version_id).toBe(second?.version_id);
    // The client's own flow has colons in its id, which the console sends percent-encoded.
    const ownFlow = `/api/admin/flows/${encodeURIComponent(`rp-service:${tenantId}:${clientId}`)}`;
    expect(ownFlow).toContain('%3A');
    await ok(ownFlow);
    await ok(`${ownFlow}/protection`, { method: 'PATCH', body: { read_only: true } });
    await ok(`${ownFlow}/protection`, { method: 'PATCH', body: { read_only: false } });
    expect(await audited('rp_service_flow_save', 'oauth_client', clientId)).toBe(2);
  }, 60_000);

  it('creates, reads, updates and deletes a screen at the version it was read at', async () => {
    const input = {
      display_name: 'Staff details',
      description: null,
      screen_kind: 'custom',
      fields: [
        {
          field: 'staff_note',
          label: 'Staff note',
          type: 'text',
          block_type: 'identity_field',
          store_to_profile: false,
          answer_targets: ['flow_event', 'record'],
        },
      ],
      localizations: {},
      settings: {},
      is_active: true,
    };
    const created = await recorded('screen-created', () =>
      ok('/api/admin/screens', { body: { ...input, screen_key: 'staff_details' } }, 201)
    );
    const { id, version } = created.screen as { id: string; version: number };
    const path = `/api/admin/screens/${id}`;
    const at = (value: number) => ({ 'If-Match': `"${String(value)}"` });
    const { screens } = await ok('/api/admin/screens');
    expect((screens as Json[]).map((screen) => screen.id)).toContain(id);
    expect((await ok(path)).screen).toMatchObject({ id, version, display_name: 'Staff details' });

    const change = { ...input, display_name: 'Staff details 2' };
    const updated = await recorded('screen-updated', () =>
      ok(path, { method: 'PUT', body: change, headers: at(version) })
    );
    expect(updated.screen).toMatchObject({ version: version + 1, display_name: 'Staff details 2' });
    const stale = { ...input, display_name: 'Stale change' };
    await ok(path, { method: 'PUT', body: stale, headers: at(version) }, 409);
    expect((await ok(path)).screen).toMatchObject({
      version: version + 1,
      display_name: 'Staff details 2',
    });
    expect(await ok(`${path}/responses`)).toEqual({ responses: [], next_cursor: null });
    await ok('/api/admin/screens/no-such-screen/responses', {}, 404);
    await ok(path, { method: 'DELETE', headers: at(version) }, 409);
    const deleted = await recorded('screen-deleted', () =>
      send(path, { method: 'DELETE', headers: at(version + 1) })
    );
    expect([200, 204], JSON.stringify(deleted.body)).toContain(deleted.status);
    await ok(path, {}, 404);
    for (const action of ['screen.created', 'screen.updated', 'screen.deleted'])
      expect(await audited(action, 'screen', id), action).toBe(1);
  }, 60_000);

  it('reads what the two pages choose from, writing no settings document', async () => {
    const documents = async () =>
      Number(
        (
          await context().admin.queryOne<{ n: number | string }>(
            'SELECT COUNT(*) AS n FROM settings_documents'
          )
        )?.n
      );
    const before = await documents();
    for (const path of [
      '/api/admin/authentication-method-profiles',
      '/api/admin/authentication-method-profiles/default',
      '/api/admin/session-profiles',
      '/api/admin/session-profiles/default',
      '/api/admin/consent-statements/usage',
      '/api/admin/custom-claims',
      `/api/admin/tenants/${tenantId}/settings/rate-limit`,
      `/api/admin/tenants/${tenantId}/settings/login-ui`,
    ])
      await ok(path);

    // A statement made as the consent pages make it: the detail reads need one.
    const now = Date.now();
    const statement = `statement-${tenantId}`;
    const version = `version-${tenantId}`;
    await context().core.execute(
      `INSERT INTO consent_statements (id, tenant_id, slug, category, legal_basis, is_active, display_order, created_at, updated_at)
       VALUES (?, ?, 'staff-terms', 'terms_of_service', 'contract', 1, 0, ?, ?)`,
      [statement, tenantId, now, now]
    );
    await context().core.execute(
      `INSERT INTO consent_statement_versions (id, tenant_id, statement_id, version, content_type, effective_at, is_current, status, created_at, updated_at)
       VALUES (?, ?, ?, '20260101', 'inline', ?, 1, 'active', ?, ?)`,
      [version, tenantId, statement, now, now, now]
    );
    const list = await ok('/api/admin/consent-statements');
    expect(JSON.stringify(list)).toContain(statement);
    const path = `/api/admin/consent-statements/${statement}`;
    expect(JSON.stringify(await ok(path))).toContain(statement);
    expect(JSON.stringify(await ok(`${path}/versions`))).toContain(version);
    await ok(`${path}/versions/${version}/localizations`);
    expect(await documents()).toBe(before);
  }, 60_000);

  it('answers 404 to the neighbours it does not serve', async () => {
    for (const [method, path] of [
      ['GET', '/api/admin/flows'],
      ['GET', '/api/admin/flows/node-types'],
      ['DELETE', `/api/admin/flows/${flowId}`],
      ['GET', '/api/admin/screens/screen-1/activity'],
      ['PATCH', `/api/admin/tenants/${tenantId}/settings/tenant`],
    ])
      expect(await send(path, { method }), `${method} ${path}`).toMatchObject({
        status: 404,
        body: { error: 'not_found' },
      });
  });
}
