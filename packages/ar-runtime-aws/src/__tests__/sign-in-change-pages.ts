// The writes of the admin console that change the Core rows a tenant signs in with (a service flow,
// its assignment, a screen, an app), over the HTTP runtime of a fresh environment, for the SQLite
// and the PostgreSQL test of it: one that would stop the sign-in is refused with nothing written,
// and one decided under a fence that moved is not made. Its own SQL runs on both engines. Not a
// test file itself.
import { randomUUID } from 'node:crypto';
import { beforeAll, expect, it } from 'vitest';
import { buildLoginFlowEditor, defaultLoginFlowSpec } from '@authrim/ar-lib-core';
import { passkeyLoginFlowDefinition } from '../tenant/passkey-login-flow-definition';
import { addSaltedMapping } from './resource-server-mapping';
import { type AdminRequest, sendAdminRequest } from './service-flow-screen-pages';
import type { SettingsPagesContext } from './settings-profile-pages';

type Json = Record<string, unknown>;
type Answer = Awaited<ReturnType<typeof sendAdminRequest>>;

const LOGIN_ORIGIN = 'https://login.id.example.test';
const FENCE = 'settings_fence:sign_in_settings';
/** Every table a refused write could have left something in, with an order of its rows. */
const CORE_TABLES = {
  flows: 'id',
  flow_versions: 'id',
  flow_assignments: 'id',
  screens: 'id',
  oauth_clients: 'client_id',
  web_origin_registry: 'id',
  idempotency_records: 'id',
} as const;

const refusal = (reason: string) => ({
  status: 400,
  body: {
    error: 'invalid_request',
    error_description: 'aws_admin_change_would_stop_sign_in',
    reason,
  },
});

export interface SignInChangeContext extends SettingsPagesContext {
  /**
   * Gives a created tenant what `createTenant` left out of what it signs in with, except the
   * tenant's keys.
   */
  completeTenant?(id: string): Promise<void>;
}

/** Registers the tests, over a tenant of their own; `context` is read when each test runs. */
export function testSignInChanges(context: () => SignInChangeContext): void {
  const tenantId = 'signs-in';
  const passkeys = passkeyLoginFlowDefinition().editor;
  const passwords = buildLoginFlowEditor(defaultLoginFlowSpec());

  /** The flow the tenant was created to sign in with. */
  let assignedFlow = '';

  beforeAll(async () => {
    await context().createTenant(tenantId);
    await context().completeTenant?.(tenantId);
    const assigned = await context().core.queryOne<{ flow_id: string }>(
      `SELECT flow_id FROM flow_assignments
        WHERE tenant_id = ? AND target_type = 'tenant' AND flow_kind = 'login' AND enabled = 1`,
      [tenantId]
    );
    assignedFlow = assigned?.flow_id ?? '';
  }, 60_000);

  const send = (path: string, init: Omit<AdminRequest, 'cookie' | 'tenantId'> = {}) =>
    sendAdminRequest(context().app, path, { ...init, cookie: context().cookie, tenantId });
  async function ok(path: string, init: Parameters<typeof send>[1] = {}, status = 200) {
    const response = await send(path, init);
    expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(status);
    return response.body;
  }

  const rows = async () =>
    Object.fromEntries(
      await Promise.all(
        Object.entries(CORE_TABLES).map(async ([table, key]) => [
          table,
          await context().core.query(
            // An administrator's request may be remembered by its key, whatever it answers.
            `SELECT * FROM ${table} WHERE tenant_id = ?${
              table === 'idempotency_records'
                ? " AND method = 'INTERNAL_ADMIN_DIRECTORY_WRITE'"
                : ''
            } ORDER BY ${key}`,
            [tenantId]
          ),
        ])
      )
    ) as Record<string, unknown[]>;
  /** The audit records of such writes: what was asked for and what came of it. */
  const receipts = async () =>
    (
      await context().admin.query<{ id: string }>(
        `SELECT id FROM admin_audit_log
          WHERE event_kind = 'receipt' AND tenant_id = ? AND id LIKE 'admin-directory-%'
          ORDER BY id`,
        [tenantId]
      )
    ).map(({ id }) => id);
  const fence = async () => {
    const row = await context().admin.queryOne<{ epoch: number | string; named: string | null }>(
      `SELECT epoch_or_version AS epoch, value_json AS named FROM admin_coordination_state
        WHERE state_key = ?`,
      [FENCE]
    );
    return { epoch: Number(row?.epoch ?? 0), named: row?.named ?? null };
  };
  const everything = async () => ({ rows: await rows(), receipts: await receipts() });

  async function changesNothing(call: () => Promise<Answer>): Promise<Answer> {
    const before = await everything();
    const answer = await call();
    expect(await everything()).toEqual(before);
    return answer;
  }

  const newKey = () => ({ 'idempotency-key': randomUUID() });
  const assign = (flowId: string, enabled = true) =>
    send('/api/admin/flow-assignments', {
      method: 'PUT',
      body: { target_type: 'tenant', flow_kind: 'login', flow_id: flowId, enabled },
    });
  const patchFlow = (flowId: string, body: Json) =>
    send(`/api/admin/flows/${encodeURIComponent(flowId)}`, { method: 'PATCH', body });
  const publish = (flowId: string) =>
    send(`/api/admin/flows/${encodeURIComponent(flowId)}/publish`, { method: 'POST' });
  const putClient = (clientId: string, body: Json) =>
    send(`/api/admin/clients/${clientId}`, { method: 'PUT', body });
  const clientBody = (name: string): Json => ({
    client_name: name,
    redirect_uris: ['https://rp.example.test/callback'],
    grant_types: ['authorization_code'],
    token_endpoint_auth_method: 'client_secret_basic',
    enabled: false,
  });
  async function createClient(name: string) {
    const created = await ok(
      '/api/admin/clients',
      { body: clientBody(name), headers: newKey() },
      201
    );
    return (created.client as { client_id: string }).client_id;
  }
  async function createFlow(name: string, editor: unknown) {
    const body = { kind: 'login', display_name: name, editor };
    const created = await ok('/api/admin/flows', { body }, 201);
    const { id } = created.flow as { id: string };
    expect((await publish(id)).status).toBe(200);
    return id;
  }
  /** Runs `call` while the tenant has no sign-in at all, for a reason nothing asked for touches. */
  async function whileFailing<T>(call: () => Promise<T>): Promise<T> {
    const set = (state: number) =>
      context().core.execute(
        `UPDATE web_origin_registry SET is_active = ?
          WHERE tenant_id = ? AND client_id = 'login-ui'`,
        [state, tenantId]
      );
    await set(0);
    try {
      return await call();
    } finally {
      await set(1);
    }
  }

  it('assigns no flow the tenant cannot sign in with, and does not turn its own off', async () => {
    const flowId = await createFlow('Passwords', passwords);
    expect(await changesNothing(() => assign(flowId))).toMatchObject(
      refusal('aws_login_flow_profile_unsupported')
    );
    expect(await changesNothing(() => assign(assignedFlow, false))).toMatchObject(
      refusal('aws_login_flow_assignment_missing')
    );
    // One it can sign in with is assigned, and the fence names the write.
    const before = await fence();
    const passkeyFlow = await createFlow('Passkeys', passkeys);
    expect((await assign(passkeyFlow)).status).toBe(200);
    const after = await fence();
    expect(after.epoch).toBeGreaterThan(before.epoch);
    expect(after.named).toContain('admin-directory-intent-flow-assignment-upsert-');
    expect((await assign(assignedFlow)).status).toBe(200);
    // Nothing to lose: the tenant cannot sign in as it is.
    await whileFailing(async () => {
      expect((await assign(flowId)).status).toBe(200);
      expect((await assign(assignedFlow)).status).toBe(200);
    });
  }, 60_000);

  it('neither publishes such a version of the assigned flow nor takes it out of use', async () => {
    const draft = (editor: unknown) =>
      patchFlow(assignedFlow, { display_name: 'Passkey Login', editor });
    expect((await draft(passwords)).status).toBe(200);
    expect(await changesNothing(() => publish(assignedFlow))).toMatchObject(
      refusal('aws_login_flow_profile_unsupported')
    );
    expect((await draft(passkeys)).status).toBe(200);
    expect((await publish(assignedFlow)).status).toBe(200);
    for (const status of ['disabled', 'draft'])
      expect(await changesNothing(() => patchFlow(assignedFlow, { status })), status).toMatchObject(
        refusal('aws_login_flow_assignment_missing')
      );
    await whileFailing(async () => {
      expect((await patchFlow(assignedFlow, { status: 'disabled' })).status).toBe(200);
      expect((await publish(assignedFlow)).status).toBe(200);
    });
  }, 60_000);

  it("judges a client's own flow where the tenant signs in with it", async () => {
    const clientId = await createClient('Own flow');
    const path = `/api/admin/clients/${clientId}/service-flow`;
    const version = async () =>
      ((await ok(path)).service_flow as { version_id: string }).version_id;
    const save = (editor: unknown, expected: string | null) =>
      send(path, { method: 'PUT', body: { editor, expected_version_id: expected } });
    expect((await save(passkeys, null)).status).toBe(200);
    expect((await save(passwords, await version())).status).toBe(200);
    expect((await save(passkeys, await version())).status).toBe(200);

    expect((await assign(`rp-service:${tenantId}:${clientId}`)).status).toBe(200);
    const current = await version();
    expect(await changesNothing(() => save(passwords, current))).toMatchObject(
      refusal('aws_login_flow_profile_unsupported')
    );
    await whileFailing(async () => {
      expect((await save(passwords, await version())).status).toBe(200);
      expect((await save(passkeys, await version())).status).toBe(200);
    });
    expect((await assign(assignedFlow)).status).toBe(200);
  }, 60_000);

  it('keeps the last screen the sign-in can be drawn with', async () => {
    const { core } = context();
    const { screens } = await ok('/api/admin/screens');
    const login = (screens as Json[]).find((screen) => screen.screen_key === 'login') as {
      id: string;
      version: number;
    };
    const turn = async (active: boolean) => {
      const { screen } = await ok(`/api/admin/screens/${login.id}`);
      return send(`/api/admin/screens/${login.id}`, {
        method: 'PUT',
        body: { is_active: active },
        headers: { 'If-Match': `"${String((screen as { version: number }).version)}"` },
      });
    };
    // The system screen takes its place.
    expect((await turn(false)).status).toBe(200);
    expect((await turn(true)).status).toBe(200);
    const system = (active: number) =>
      core.execute(
        `UPDATE screens SET is_active = ? WHERE is_system = 1
          AND screen_key IN ('login', 'login_template')`,
        [active]
      );
    await system(0);
    try {
      expect(await changesNothing(() => turn(false))).toMatchObject(
        refusal('aws_login_flow_profile_unsupported')
      );
      await whileFailing(async () => {
        expect((await turn(false)).status).toBe(200);
        expect((await turn(true)).status).toBe(200);
      });
    } finally {
      await system(1);
    }
    // A screen of any other name is deleted as before.
    const { screen } = await ok(
      '/api/admin/screens',
      {
        body: {
          screen_key: 'spare',
          display_name: 'Spare',
          screen_kind: 'custom',
          fields: [
            {
              field: 'note',
              label: 'Note',
              type: 'text',
              block_type: 'identity_field',
              store_to_profile: false,
              answer_targets: ['record'],
            },
          ],
          localizations: {},
          settings: {},
          is_active: true,
        },
      },
      201
    );
    const spare = `/api/admin/screens/${(screen as { id: string }).id}`;
    expect([200, 204]).toContain((await send(spare, { method: 'DELETE' })).status);
  }, 60_000);

  const deleteLoginClient = () => send('/api/admin/clients/login-ui', { method: 'DELETE' });

  it('keeps the login client and its origin usable', async () => {
    // Complete enough for an update of what it may do.
    await context().core.execute(
      `UPDATE oauth_clients SET redirect_uris = ? WHERE tenant_id = ? AND client_id = 'login-ui'`,
      [JSON.stringify([`${LOGIN_ORIGIN}/callback`]), tenantId]
    );
    const update = (body: Json) => () => putClient('login-ui', body);
    const disable = update({ enabled: false });
    const calls: Array<[string, () => Promise<Answer>]> = [
      ['aws_login_client_unavailable', disable],
      ['aws_login_client_channel_unavailable', update({ allowed_channels: ['server'] })],
      ['aws_login_origin_unavailable', update({ web_origin_registry: { origins: [] } })],
      ['aws_login_client_unavailable', deleteLoginClient],
      [
        'aws_login_client_unavailable',
        () =>
          send('/api/admin/clients/login-ui/regenerate-secret', { body: {}, headers: newKey() }),
      ],
    ];
    for (const [reason, call] of calls)
      expect(await changesNothing(call), reason).toMatchObject(refusal(reason));
    await whileFailing(async () => {
      expect((await disable()).status).toBe(200);
    });
    // Usable again: a tenant that cannot sign in may be changed in any way.
    await context().core.execute(
      "UPDATE oauth_clients SET enabled = 1 WHERE tenant_id = ? AND client_id = 'login-ui'",
      [tenantId]
    );
    expect((await putClient('login-ui', { client_name: 'Login UI 2' })).status).toBe(200);
  }, 60_000);

  it('gives no app a mapping the tenant cannot be served with', async () => {
    const clientId = await createClient('Mapped app');
    const fieldMappingSetId = await addSaltedMapping(context().admin, { id: 'salted', tenantId });
    const chosen = { identity_mapping: { fieldMappingSetId } };
    // The second where the tenant's keys cannot be opened to look for the salt.
    const refused = {
      ...refusal(''),
      body: {
        ...refusal('').body,
        reason: expect.stringMatching(
          /^aws_(tenant_identity_mapping_dependency|admin_change_guard)_unavailable$/u
        ) as string,
      },
    };
    const history = () =>
      context().admin.query('SELECT id FROM admin_config_history WHERE tenant_id = ?', [tenantId]);
    const before = await history();
    expect(await changesNothing(() => putClient(clientId, chosen))).toMatchObject(refused);
    expect(await history()).toEqual(before);
    const body = { ...clientBody('Mapped from the start'), ...chosen };
    const create = () => send('/api/admin/clients', { body, headers: newKey() });
    expect(await changesNothing(create)).toMatchObject(refused);
    expect((await putClient(clientId, { identity_mapping: { mode: 'none' } })).status).toBe(200);
    // Without the tenant's keys no choice of this mapping can be judged.
    if (context().completeTenant) return;
    await whileFailing(async () => {
      expect((await putClient(clientId, chosen)).status).toBe(200);
      expect((await putClient(clientId, { identity_mapping: null })).status).toBe(200);
    });
  }, 60_000);

  const methods = `/api/admin/tenants/${tenantId}/settings/oauth`;
  const saveSetting = async (value: number) => {
    const { version } = (await ok(methods)) as { version: string };
    return send(methods, {
      method: 'PATCH',
      body: { ifMatch: version, set: { 'oauth.access_token_expiry': value } },
    });
  };

  it('makes only one of a change and a settings save that are judged together', async () => {
    // The change was judged first and the save committed first.
    let other: Answer | undefined;
    context().commits.before(async () => {
      other = await saveSetting(1801);
    });
    expect(await changesNothing(() => assign(assignedFlow))).toMatchObject({
      status: 409,
      body: { error: 'conflict' },
    });
    expect(other?.status, JSON.stringify(other?.body)).toBe(200);
    // And the other way round.
    context().commits.before(async () => {
      other = await assign(assignedFlow);
    });
    expect(await saveSetting(1802)).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(other?.status, JSON.stringify(other?.body)).toBe(200);
    expect((await ok(methods)).values).toMatchObject({ 'oauth.access_token_expiry': 1801 });
  }, 60_000);

  it('leaves an app and its history as they were when a save came first', async () => {
    const clientId = await createClient('Raced app');
    const history = () =>
      context().admin.query<{ status: string }>(
        "SELECT status FROM admin_config_history WHERE tenant_id = ? AND status = 'pending'",
        [tenantId]
      );
    context().commits.before(async () => {
      expect((await saveSetting(1803)).status).toBe(200);
    });
    expect(
      await changesNothing(() => putClient(clientId, { identity_mapping: { mode: 'none' } }))
    ).toMatchObject({ status: 409, body: { error: 'conflict' } });
    expect(await history()).toEqual([]);
  }, 60_000);

  /** Makes the fence name a change asked for at `requestedAt` and not made: its marker's ID. */
  async function name(requestedAt: number): Promise<string> {
    const uuid = randomUUID();
    const outside_write = {
      intentId: `admin-directory-intent-flow-publish-${uuid}`,
      tenantId,
      requestedAt,
    };
    await context().admin.execute(
      'UPDATE admin_coordination_state SET value_json = ? WHERE state_key = ?',
      [JSON.stringify({ outside_write }), FENCE]
    );
    return `__authrim_internal_admin_directory_write_v1__:${uuid}`;
  }
  const unnamed = () =>
    context().admin.execute(
      'UPDATE admin_coordination_state SET value_json = NULL WHERE state_key = ?',
      [FENCE]
    );
  const deleteClient = (clientId: string) =>
    send(`/api/admin/clients/${clientId}`, { method: 'DELETE' });
  const conflicts = { status: 409, body: { error: 'conflict' } };
  /** The tenant's own `login` screen, as the console reads it. */
  async function loginScreen() {
    const { screens } = await ok('/api/admin/screens');
    return (screens as Json[]).find((screen) => screen.screen_key === 'login') as
      | { id: string; version: number }
      | undefined;
  }

  it('makes no change judged on a tenant that failed once another made it pass', async () => {
    // An app that chooses a mapping that is not there is all that is wrong with the tenant.
    const fault = async () => {
      const clientId = await createClient('Faulty app');
      await context().core.execute(
        'UPDATE oauth_clients SET identity_mapping = ? WHERE tenant_id = ? AND client_id = ?',
        [JSON.stringify({ fieldMappingSetId: 'no-such-set' }), tenantId, clientId]
      );
      return clientId;
    };
    const turnOff = () => patchFlow(assignedFlow, { status: 'disabled' });
    const flowStatus = () =>
      context().core.queryOne('SELECT status FROM flows WHERE id = ?', [assignedFlow]);
    let clientId = await fault();
    let repaired: Answer | undefined;
    context().commits.before(async () => {
      repaired = await deleteClient(clientId);
    });
    expect(await turnOff()).toMatchObject(conflicts);
    expect(repaired?.status, JSON.stringify(repaired?.body)).toBe(200);
    expect(await flowStatus()).toEqual({ status: 'published' });
    // Tried again, it is judged with the tenant that passes.
    expect(await changesNothing(turnOff)).toMatchObject(
      refusal('aws_login_flow_assignment_missing')
    );

    // And while such a change is still being made, the tenant is not made to pass either.
    clientId = await fault();
    await name(Date.now());
    expect(await changesNothing(() => deleteClient(clientId))).toMatchObject(conflicts);
    await unnamed();
    expect((await deleteClient(clientId)).status).toBe(200);
  }, 60_000);

  it('makes no such change once a read of the screens brought the sign-in screen back', async () => {
    const { core } = context();
    const system = (active: number) =>
      core.execute(
        `UPDATE screens SET is_active = ? WHERE is_system = 1
          AND screen_key IN ('login', 'login_template')`,
        [active]
      );
    const remove = () =>
      core.execute("DELETE FROM screens WHERE tenant_id = ? AND screen_key = 'login'", [tenantId]);
    const own = () =>
      core.query("SELECT id FROM screens WHERE tenant_id = ? AND screen_key = 'login'", [tenantId]);
    await loginScreen();
    await system(0);
    try {
      await remove();
      let read: unknown;
      context().commits.before(async () => {
        read = await loginScreen();
      });
      expect(await patchFlow(assignedFlow, { status: 'disabled' })).toMatchObject(conflicts);
      expect(read).toBeDefined();
      expect((await fence()).named).toContain('admin-directory-intent-screen-defaults-updated-');
      // Read again there is nothing to write.
      const before = await fence();
      expect(await changesNothing(() => send('/api/admin/screens'))).toMatchObject({ status: 200 });
      expect(await fence()).toEqual(before);
      // While another change is being made the read answers, and leaves the screens as they are.
      await remove();
      await name(Date.now());
      expect(await changesNothing(() => send('/api/admin/screens'))).toMatchObject({ status: 200 });
      expect(await own()).toEqual([]);
      await unnamed();
      expect(await loginScreen()).toBeDefined();
    } finally {
      await system(1);
    }
  }, 60_000);

  it('moves the fence for each write of what a sign-in is judged by, and for no other', async () => {
    await loginScreen();
    const created = async (kind: string, body: Json, path: string) => {
      const answer = await send(path, { body, headers: newKey() });
      expect(answer.status, JSON.stringify(answer.body)).toBe(201);
      return answer.body[kind] as { id: string; client_id: string; version: number };
    };
    const spareScreen = (screen_key: string): Json => ({
      screen_key,
      display_name: 'Spare',
      screen_kind: 'custom',
      fields: [{ field: 'heading.spare', label: 'Spare', block_type: 'heading', order: 10 }],
      localizations: {},
      settings: {},
      is_active: true,
    });
    const renameScreen = (id: string, version: number) =>
      send(`/api/admin/screens/${id}`, {
        method: 'PUT',
        body: { description: 'Changed' },
        headers: { 'If-Match': `"${String(version)}"` },
      });
    let client = '';
    let flow = '';
    let screen = { id: '', version: 0 };
    const saveOwnFlow = async (kind: string) =>
      send(`/api/admin/clients/${client}/service-flow?kind=${kind}`, {
        method: 'PUT',
        body: { editor: passkeys, expected_version_id: null },
      });
    const steps: Array<[string, string | null, () => Promise<unknown>]> = [
      [
        'a new app',
        'client-created',
        async () => {
          client = (await created('client', clientBody('Takes part'), '/api/admin/clients'))
            .client_id;
        },
      ],
      ['its name', null, () => putClient(client, { client_name: 'Renamed' })],
      [
        'its mapping',
        'client-updated',
        () => putClient(client, { identity_mapping: { mode: 'none' } }),
      ],
      ['its first own flow', 'rp-service-flow-save', () => saveOwnFlow('login')],
      [
        'a draft flow',
        null,
        async () => {
          const body = { kind: 'login', display_name: 'Draft', editor: passkeys };
          flow = (await created('flow', body, '/api/admin/flows')).id;
        },
      ],
      ['its text', null, () => patchFlow(flow, { description: 'Changed' })],
      ['its publication', 'flow-publish', () => publish(flow)],
      ['its status', 'flow-update', () => patchFlow(flow, { status: 'draft' })],
      [
        'its protection',
        null,
        () =>
          send(`/api/admin/flows/${flow}/protection`, {
            method: 'PATCH',
            body: { read_only: true },
          }),
      ],
      [
        'the assignment of an app',
        null,
        () =>
          send('/api/admin/flow-assignments', {
            method: 'PUT',
            body: {
              target_type: 'oidc_client',
              target_id: client,
              flow_kind: 'login',
              flow_id: assignedFlow,
            },
          }),
      ],
      ['the assignment of the tenant', 'flow-assignment-upsert', () => assign(assignedFlow)],
      [
        'the sign-in screen',
        'screen-updated',
        async () => {
          const login = await loginScreen();
          return renameScreen(login?.id ?? '', login?.version ?? 0);
        },
      ],
      [
        'another screen',
        null,
        async () => {
          screen = await created('screen', spareScreen('spare_2'), '/api/admin/screens');
        },
      ],
      ['its content', null, () => renameScreen(screen.id, screen.version)],
      ['its removal', null, () => send(`/api/admin/screens/${screen.id}`, { method: 'DELETE' })],
      ['the removal of the app', 'client-deleted', () => deleteClient(client)],
    ];
    for (const [what, action, step] of steps) {
      const before = await fence();
      const answer = (await step()) as Answer | undefined;
      if (answer)
        expect([200, 204], `${what}: ${JSON.stringify(answer.body)}`).toContain(answer.status);
      const after = await fence();
      expect(after.epoch - before.epoch, what).toBe(action === null ? 0 : 1);
      if (action !== null) expect(after.named).toContain(`admin-directory-intent-${action}-`);
    }
    // No screen can be made under the keys the sign-in step is drawn with.
    for (const key of ['login', 'login_template'])
      expect(
        (await changesNothing(() => send('/api/admin/screens', { body: spareScreen(key) }))).status
      ).toBe(409);
  }, 120_000);

  it('judges nothing while a named change may still be made, and later rules it out', async () => {
    await name(Date.now());
    expect(await changesNothing(() => assign(assignedFlow))).toMatchObject({
      status: 409,
      body: { error: 'conflict' },
    });
    expect(await changesNothing(() => saveSetting(1804))).toMatchObject({
      status: 409,
      body: { error: 'conflict' },
    });
    // Its request ended long ago: it is given its rejection, under the ID its commit would need.
    const marker = await name(Date.now() - 600_000);
    expect((await assign(assignedFlow)).status).toBe(200);
    const row = await context().core.queryOne<{ status: string }>(
      'SELECT status FROM idempotency_records WHERE id = ?',
      [marker]
    );
    expect(row?.status).toBe('rejected');
    expect((await saveSetting(1804)).status).toBe(200);
  }, 60_000);

  // Last: nothing makes the login client again.
  it('lets the login client of a tenant that cannot sign in be deleted', async () => {
    expect(await changesNothing(deleteLoginClient)).toMatchObject(
      refusal('aws_login_client_unavailable')
    );
    await whileFailing(async () => {
      expect((await deleteLoginClient()).status).toBe(200);
    });
  }, 60_000);
}
