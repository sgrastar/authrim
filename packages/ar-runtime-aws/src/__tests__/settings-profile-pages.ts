// What the admin console's settings pages and its sign-in method and session profile pages save,
// over the HTTP runtime of a fresh environment, for the SQLite and the PostgreSQL test of it: each
// save with what it leaves in the Admin database and the audit records it writes. Its own SQL runs
// on both engines. Not a test file itself.
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { PlatformProfileRepository } from '@authrim/ar-lib-core';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core/db/adapter';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';
import { addResourceServerMapping, allowMappedEmail } from './resource-server-mapping';
import {
  type AdminRequest,
  type PagesContext,
  sendAdminRequest,
} from './service-flow-screen-pages';

type Json = Record<string, unknown>;
type Settings = { version: string; values: Json };
type Profile = { id: string; name: string; values: Json; version: number | string | null };

const HUMAN_VERIFICATION = 'authentication-methods.human_verification.login_enabled';
const TOTP = 'authentication-methods.totp.login_enabled';
const EMAIL_CODE = 'authentication-methods.email_otp.login_enabled';
const PASSKEY = 'authentication-methods.passkey.login_enabled';

/** The answer to a save after which the tenant could not sign in. */
const stopsSignIn = (reason: string) => ({
  status: 400,
  body: {
    error: 'invalid_request',
    error_description: 'aws_admin_settings_would_stop_sign_in',
    reason,
  },
});

/**
 * Lets a test act between the moment a save was decided and its commit: `before` runs once, just
 * before the next batch of a watched Admin adapter that moves a settings fence.
 */
export function fencedCommits() {
  type Run = (statements: PreparedStatement[]) => Promise<void>;
  const fenced = (statements: PreparedStatement[]) =>
    /^UPDATE admin_coordination_state SET epoch/u.test(statements[0]?.sql ?? '');
  let next: { run: Run; when: typeof fenced } | null = null;
  return {
    /** `when`: another batch than the next one that moves the fence. */
    before(run: Run, when = fenced): void {
      next = { run, when };
    },
    watch<T extends DatabaseAdapter>(adapter: T): T {
      const batch = adapter.batch.bind(adapter);
      adapter.batch = async (statements, options) => {
        const waiting = next;
        if (waiting?.when(statements)) {
          next = null;
          await waiting.run(statements);
        }
        return batch(statements, options);
      };
      return adapter;
    },
  };
}

export interface SettingsPagesContext extends PagesContext {
  /** Watches the Admin adapter the app commits through. */
  commits: ReturnType<typeof fencedCommits>;
  /** Creates a tenant and activates it, as the environment does. */
  createTenant(id: string): Promise<void>;
}

/** Registers the tests for one tenant; `context` is read when each test runs. */
export function testSettingsAndProfilePages(
  tenantId: string,
  context: () => SettingsPagesContext
): void {
  const send = (path: string, init: Omit<AdminRequest, 'cookie' | 'tenantId'> = {}) =>
    sendAdminRequest(context().app, path, { ...init, cookie: context().cookie, tenantId });

  /** A request that must answer `status`: its body. */
  async function ok(path: string, init: Parameters<typeof send>[1] = {}, status = 200) {
    const response = await send(path, init);
    expect(response.status, `${path}: ${JSON.stringify(response.body)}`).toBe(status);
    return response.body;
  }

  const settings = async (path: string) => (await ok(path)) as unknown as Settings;
  const save = (path: string, ifMatch: string, set: Json) =>
    send(path, { method: 'PATCH', body: { ifMatch, set } });

  /** The audit records `run` adds for settings and profiles, as the audit page lists them. */
  async function recording<T>(run: () => Promise<T>, auditTenant = tenantId) {
    const list = async () => {
      const { status, body } = await sendAdminRequest(
        context().app,
        '/api/admin/admin-audit-log?limit=100',
        { cookie: context().cookie, tenantId: auditTenant }
      );
      expect(status, JSON.stringify(body)).toBe(200);
      return body.items as Array<Record<string, string>>;
    };
    const before = new Set((await list()).map((item) => item.id));
    const result = await run();
    const records = (await list())
      .filter(
        (item) =>
          !before.has(item.id) &&
          ['settings', 'authentication_method_profile', 'session_profile'].includes(
            item.resource_type
          )
      )
      .map((item) => `${item.action} ${item.resource_id} ${item.result}`);
    return { result, records };
  }

  /** Saves one value that is not in effect yet: 200, one record, and the value reads back. */
  async function savesOnce(
    path: string,
    resourceId: string,
    key: string,
    value: unknown,
    auditTenant = tenantId
  ) {
    const before = await settings(path);
    expect(before.values[key], key).not.toEqual(value);
    const { result, records } = await recording(
      () => save(path, before.version, { [key]: value }),
      auditTenant
    );
    expect(result.status, `${path}: ${JSON.stringify(result.body)}`).toBe(200);
    expect(records).toEqual([`settings.settings.updated ${resourceId} success`]);
    const after = await settings(path);
    expect(after.values[key]).toEqual(value);
    expect(after.version).not.toBe(before.version);
    return { before, after };
  }

  const tenantPath = (category: string) => `/api/admin/tenants/${tenantId}/settings/${category}`;

  it.each([
    ['session', 'session.default_ttl', 43_200_000],
    ['oauth', 'oauth.access_token_expiry', 1800],
    ['security', 'security.pkce_required', true],
    ['login-ui', 'login-ui.brand_name', 'Example'],
    ['authentication-methods', EMAIL_CODE, true],
  ])(
    'saves the %s settings, and refuses a stale save',
    async (category, key, value) => {
      const path = tenantPath(category);
      const { before, after } = await savesOnce(path, `tenant:${tenantId}:${category}`, key, value);
      const stale = await recording(() =>
        save(path, before.version, { [key]: before.values[key] })
      );
      expect(stale.result.status, JSON.stringify(stale.result.body)).toBe(409);
      expect(stale.records.filter((record) => record.endsWith(' success'))).toEqual([]);
      expect(await settings(path)).toEqual(after);
    },
    60_000
  );

  it('refuses a change of human verification before the save, alone or with another', async () => {
    const path = tenantPath('authentication-methods');
    const before = await settings(path);
    expect(before.values[HUMAN_VERIFICATION]).toBe(false);
    for (const set of [
      { [HUMAN_VERIFICATION]: true },
      { [HUMAN_VERIFICATION]: true, 'authentication-methods.email_otp.login_enabled': false },
    ]) {
      const { result, records } = await recording(() => save(path, before.version, set));
      expect(result).toMatchObject({
        status: 400,
        body: {
          error: 'invalid_request',
          error_description: 'aws_admin_human_verification_settings_unsupported',
        },
      });
      expect(records.filter((record) => record.endsWith(' success'))).toEqual([]);
    }
    expect(await settings(path)).toEqual(before);
    // Naming the value that holds already is no change.
    expect((await save(path, before.version, { [HUMAN_VERIFICATION]: false })).status).toBe(200);
  }, 60_000);

  it.each([
    ['authentication-methods', TOTP, true, 'aws_login_methods_unsupported'],
    ['authentication-methods', PASSKEY, false, 'aws_passkey_method_disabled'],
    ['security', 'security.par_required', true, 'aws_par_required_policy_unsupported'],
  ])(
    'refuses a save of the %s settings that would stop the sign-in: %s %s',
    async (category, key, value, code) => {
      const path = tenantPath(category);
      const before = await settings(path);
      const { result, records } = await recording(() =>
        save(path, before.version, { [key]: value })
      );
      expect(result).toMatchObject(stopsSignIn(code));
      expect(records.filter((record) => record.endsWith(' success'))).toEqual([]);
      expect(await settings(path)).toEqual(before);
      // A save the sign-in can serve goes on from the same version.
      const supported = category === 'security' ? 'security.pkce_required' : EMAIL_CODE;
      const saved = await save(path, before.version, { [supported]: !before.values[supported] });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    },
    60_000
  );

  const methods = '/api/admin/platform/settings/authentication-methods';
  const profiles = '/api/admin/platform/settings/profiles';
  const locked = 'profiles.method.default_locked';

  /**
   * Gives every tenant its own value for TOTP: those go before the platform's, until the Default
   * is locked. (A tenant whose Default was reverted has none until it saves one.)
   */
  async function tenantsKeepTotpOff() {
    for (const id of new Set(['default', tenantId])) {
      const own = `/api/admin/tenants/${id}/settings/authentication-methods`;
      const as = { cookie: context().cookie, tenantId: id };
      const { body } = await sendAdminRequest(context().app, own, as);
      const kept = await sendAdminRequest(context().app, own, {
        ...as,
        method: 'PATCH',
        body: { ifMatch: body.version, set: { [TOTP]: false } },
      });
      expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    }
  }

  it('refuses a platform save that would stop the sign-in of a tenant', async () => {
    await tenantsKeepTotpOff();
    const first = await settings(methods);
    expect((await save(methods, first.version, { [TOTP]: true })).status).toBe(200);
    const before = await settings(profiles);
    const { result, records } = await recording(
      () => save(profiles, before.version, { [locked]: true }),
      'default'
    );
    expect(result).toMatchObject(stopsSignIn('aws_login_methods_unsupported'));
    expect(records.filter((record) => record.endsWith(' success'))).toEqual([]);
    expect(await settings(profiles)).toEqual(before);
    const supported = await settings(methods);
    expect((await save(methods, supported.version, { [TOTP]: false })).status).toBe(200);
  }, 60_000);

  it('saves only one of two judged saves that overlap, and the sign-in still works', async () => {
    await tenantsKeepTotpOff();
    const before = await settings(profiles);
    const lock = () => save(profiles, before.version, { [locked]: true });
    // Decided first, committed second: each would pass alone, both together would not.
    const { result, records } = await recording(async () => {
      let other: Awaited<ReturnType<typeof save>> | undefined;
      context().commits.before(async () => {
        const { version } = await settings(methods);
        other = await save(methods, version, { [TOTP]: true });
      });
      return { lock: await lock(), other };
    }, 'default');
    expect(result.other?.status, JSON.stringify(result.other?.body)).toBe(200);
    expect(result.lock).toMatchObject({
      status: 409,
      body: { error: 'conflict', currentVersion: before.version },
    });
    expect(records.filter((record) => record.endsWith(' success'))).toEqual([
      'settings.settings.updated platform:platform:authentication-methods success',
    ]);
    expect(await settings(profiles)).toEqual(before);
    // Tried again, it is judged with what the other one saved.
    expect(await lock()).toMatchObject(stopsSignIn('aws_login_methods_unsupported'));
    const { version } = await settings(methods);
    expect((await save(methods, version, { [TOTP]: false })).status).toBe(200);
  }, 60_000);

  it('judges a tenant created while a platform save was being judged', async () => {
    await tenantsKeepTotpOff();
    const first = await settings(methods);
    expect((await save(methods, first.version, { [TOTP]: true })).status).toBe(200);
    // Every tenant there is cannot sign in as it is, so only a new one can stand in the way.
    const documents = new DatabaseSettingsCanonicalStore(context().admin);
    const tenants = await context().core.query<{ id: string }>(
      "SELECT id FROM tenants WHERE lifecycle_state = 'active' ORDER BY id"
    );
    const loginUi = async (id: string, change: (data: Json) => Json) => {
      const scope = { type: 'tenant', id } as const;
      const data = change({ ...(await documents.load('login-ui', scope))?.data });
      await documents.replace('login-ui', scope, { data, version: generateVersion(data) });
    };
    const lite = 'login-ui.lite_mode';
    for (const { id } of tenants) await loginUi(id, (data) => ({ ...data, [lite]: 'always' }));

    const before = await settings(profiles);
    const lock = () => save(profiles, before.version, { [locked]: true });
    let created = false;
    const { result, records } = await recording(() => {
      context().commits.before(async () => {
        await context().createTenant(`late-${tenantId}`);
        created = true;
      });
      return lock();
    }, 'default');
    expect(created).toBe(true);
    expect(result, JSON.stringify(result.body)).toMatchObject({
      status: 409,
      body: { error: 'conflict', currentVersion: before.version },
    });
    expect(records.filter((record) => record.endsWith(' success'))).toEqual([]);
    expect(await settings(profiles)).toEqual(before);
    // Tried again, it is judged for the new tenant too.
    expect(await lock()).toMatchObject(stopsSignIn('aws_login_methods_unsupported'));

    for (const { id } of tenants) await loginUi(id, (data) => ({ ...data, [lite]: 'off' }));
    const { version } = await settings(methods);
    expect((await save(methods, version, { [TOTP]: false })).status).toBe(200);
  }, 60_000);

  it('saves and reverts the Default session rules, one record for each document', async () => {
    const path = '/api/admin/session-profiles/default';
    const documents = async () => ({
      session: await settings(tenantPath('session')),
      oauth: await settings(tenantPath('oauth')),
    });
    const read = async () => (await ok(path)).profile as Profile;
    const start = await read();
    const values = {
      'session.default_ttl':
        start.values['session.default_ttl'] === 7_200_000 ? 3_600_000 : 7_200_000,
      'oauth.sso_enabled': !start.values['oauth.sso_enabled'],
    };
    const put = (version: Profile['version']) =>
      send(path, { method: 'PUT', body: { name: 'Default', version, values } });
    const both = ['oauth', 'session'].map(
      (category) => `settings.settings.updated tenant:${tenantId}:${category} success`
    );
    const settingsRecords = (records: string[]) =>
      records.filter((record) => record.startsWith('settings.settings.updated')).sort();

    const saved = await recording(() => put(start.version));
    expect(saved.result.status, JSON.stringify(saved.result.body)).toBe(200);
    expect(settingsRecords(saved.records)).toEqual(both);
    expect((await read()).values).toMatchObject(values);
    const after = await documents();
    expect(after.session.values).toMatchObject({
      'session.default_ttl': values['session.default_ttl'],
    });
    expect(after.oauth.values).toMatchObject({ 'oauth.sso_enabled': values['oauth.sso_enabled'] });

    const stale = await recording(() => put(start.version));
    expect(stale.result.status, JSON.stringify(stale.result.body)).toBe(409);
    expect(stale.records.filter((record) => record.endsWith(' success'))).toEqual([]);
    expect(await documents()).toEqual(after);

    const reverted = await recording(() => send(path, { method: 'DELETE' }));
    expect(reverted.result.status, JSON.stringify(reverted.result.body)).toBe(200);
    expect(settingsRecords(reverted.records)).toEqual(both);
    expect((await read()).values['oauth.sso_enabled']).not.toBe(values['oauth.sso_enabled']);
  }, 60_000);

  it('refuses this environment’s own issuer as an outside token issuer', async () => {
    const path = tenantPath('tokens');
    const { version } = await settings(path);
    const own =
      tenantId === 'default' ? 'https://id.example.test' : `https://${tenantId}.id.example.test`;
    const refused = await save(path, version, { 'tokens.id_jag_allowed_issuers': [own] });
    expect(refused.status, JSON.stringify(refused.body)).toBe(400);
    expect(JSON.stringify(refused.body)).toContain('own_issuer_not_allowed');
    expect((await settings(path)).version).toBe(version);
    await savesOnce(path, `tenant:${tenantId}:tokens`, 'tokens.id_jag_allowed_issuers', [
      'https://issuer.example.net',
    ]);
  }, 60_000);

  /** Creates an app of the tenant: its id. */
  async function createClient(name: string) {
    const created = await ok(
      '/api/admin/clients',
      {
        body: {
          client_name: name,
          redirect_uris: ['https://rp.example.test/callback'],
          grant_types: ['authorization_code'],
          token_endpoint_auth_method: 'client_secret_basic',
          enabled: false,
        },
        headers: { 'idempotency-key': randomUUID() },
      },
      201
    );
    return (created.client as { client_id: string }).client_id;
  }

  it('releases extended claims at introspection only where every app can be answered', async () => {
    const path = tenantPath('tokens');
    const extended = 'tokens.introspection_extended_claims';
    const clientId = await createClient('Resource server');
    const { admin } = context();
    const mapping = { id: randomUUID(), tenantId, clientId };
    await addResourceServerMapping(admin, mapping);
    await allowMappedEmail(admin, mapping, false);
    const before = await settings(path);
    expect(before.values[extended]).toBe(false);
    const { result, records } = await recording(() =>
      save(path, before.version, { [extended]: true })
    );
    expect(result).toMatchObject(stopsSignIn('aws_tenant_identity_mapping_dependency_unavailable'));
    expect(records.filter((record) => record.endsWith(' success'))).toEqual([]);
    expect(await settings(path)).toEqual(before);
    // Once the app's profile allows what its mapping releases, the same save goes through.
    await allowMappedEmail(admin, mapping, true);
    const { after } = await savesOnce(path, `tenant:${tenantId}:tokens`, extended, true);
    expect((await save(path, after.version, { [extended]: false })).status).toBe(200);
  }, 60_000);

  it("saves a client's own settings", async () => {
    const clientId = await createClient('Settings client');
    await savesOnce(
      `/api/admin/clients/${clientId}/settings/oauth`,
      `client:${clientId}:oauth`,
      'oauth.access_token_expiry',
      900
    );
    await ok(`/api/admin/clients/${clientId}/settings`);
  }, 60_000);

  it('saves platform settings, and asks for a step-up where a protection is weakened', async () => {
    const path = '/api/admin/platform/settings/security';
    // A platform save is recorded for the administrator's own tenant, whichever tenant the page
    // shows. Each tenant's run needs a value that is not in effect yet.
    const key = 'security.admin_last_resort_reenroll_window_seconds';
    const current = (await settings(path)).values[key] as number;
    const { after } = await savesOnce(
      path,
      'platform:platform:security',
      key,
      current + 60,
      'default'
    );
    const { result, records } = await recording(
      () => save(path, after.version, { 'security.admin_step_up_enforced': false }),
      'default'
    );
    expect(result).toMatchObject({ status: 403, body: { error: 'step_up_required' } });
    expect(typeof result.body.step_up_id).toBe('string');
    expect(records.filter((record) => record.endsWith(' success'))).toEqual([]);
    expect(await settings(path)).toEqual(after);
  }, 60_000);

  it.each([
    ['authentication-method-profiles', 'authentication_method', { [PASSKEY]: true }],
    ['session-profiles', 'session', { 'oauth.sso_enabled': true }],
  ])(
    'creates, changes and deletes one of the %s',
    async (collection, kind, values) => {
      const base = `/api/admin/${collection}`;
      const made = await recording(() => send(base, { body: { name: 'Members', values } }));
      expect(made.result.status, JSON.stringify(made.result.body)).toBe(201);
      const { id } = made.result.body.profile as Profile;
      const record = (event: string) => [`${kind}.profile.${event} ${id} success`];
      expect(made.records).toEqual(record('created'));

      const put = (version: number, name: string) =>
        send(`${base}/${id}`, { method: 'PUT', body: { name, version, values: {} } });
      const changed = await recording(() => put(1, 'Staff'));
      expect(changed.result.status, JSON.stringify(changed.result.body)).toBe(200);
      expect(changed.records).toEqual(record('updated'));
      const stale = await recording(() => put(1, 'Late'));
      expect(stale.result).toMatchObject({ status: 409, body: { current_version: 2 } });
      expect(stale.records).toEqual([]);
      expect((await ok(`${base}/${id}`)).profile).toMatchObject({
        name: 'Staff',
        values: {},
        version: 2,
      });

      const taken = await send(base, { body: { name: 'staff', values } });
      expect(taken).toMatchObject({ status: 409, body: { error: 'profile_name_taken' } });
      const deleted = await recording(() => send(`${base}/${id}`, { method: 'DELETE' }));
      expect(deleted.result.status).toBe(204);
      expect(deleted.records).toEqual(record('deleted'));
      await ok(`${base}/${id}`, {}, 404);
      await ok(`${base}/${id}`, { method: 'DELETE' }, 404);
    },
    60_000
  );

  it.each([
    ['authentication-method-profiles', 'method' as const, { [PASSKEY]: true }],
    ['session-profiles', 'session' as const, { 'oauth.sso_enabled': true }],
  ])(
    'keeps the tenant’s own copy of a platform profile (%s)',
    async (collection, method, values) => {
      // Made as the platform's pages make it, which this environment does not serve.
      const shared = await new PlatformProfileRepository(context().admin, method).create(
        { name: `Shared ${randomUUID()}`, values },
        'platform-admin'
      );
      if (shared.status !== 'created') throw new Error('platform_profile_not_created');
      const { id } = shared.profile;
      const path = `/api/admin/${collection}/${id}`;
      const put = (version: number | null, next: Json) =>
        recording(() => send(path, { method: 'PUT', body: { version, values: next } }));
      const kind = method === 'method' ? 'authentication_method' : 'session';
      const record = (event: string) => [`${kind}.profile.override_${event} ${id} success`];
      const made = await put(null, {});
      expect(made.result.status, JSON.stringify(made.result.body)).toBe(200);
      expect(made.records).toEqual(record('created'));
      const changed = await put(1, values);
      expect(changed.result.status, JSON.stringify(changed.result.body)).toBe(200);
      expect(changed.records).toEqual(record('updated'));
      expect((await put(1, {})).result.status).toBe(409);
      const removed = await recording(() => send(path, { method: 'DELETE' }));
      expect(removed.result.status, JSON.stringify(removed.result.body)).toBe(200);
      expect(removed.records).toEqual(record('removed'));
    },
    60_000
  );

  it('saves the Default sign-in methods, and refuses human verification there too', async () => {
    const path = '/api/admin/authentication-method-profiles/default';
    const before = (await ok(path)).profile as Profile;
    const put = (version: Profile['version'], values: Json) =>
      send(path, { method: 'PUT', body: { name: 'Default', version, values } });
    const refused = await put(before.version, { [HUMAN_VERIFICATION]: true });
    expect(refused).toMatchObject({
      status: 400,
      body: { error_description: 'aws_admin_human_verification_settings_unsupported' },
    });
    expect((await ok(path)).profile).toEqual(before);

    // Nor a method the sign-in runtime cannot serve.
    const unsupported = await recording(() => put(before.version, { [TOTP]: true }));
    expect(unsupported.result).toMatchObject(stopsSignIn('aws_login_methods_unsupported'));
    expect(unsupported.records.filter((record) => record.endsWith(' success'))).toEqual([]);
    expect((await ok(path)).profile).toEqual(before);

    const next = !before.values[EMAIL_CODE];
    const saved = await put(before.version, { [EMAIL_CODE]: next });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(((await ok(path)).profile as Profile).values[EMAIL_CODE]).toBe(next);
    // The revert clears the human verification settings too, which hold their defaults.
    const reverted = await send(path, { method: 'DELETE' });
    expect(reverted.status, JSON.stringify(reverted.body)).toBe(200);
  }, 60_000);

  it('refuses human verification in a named method profile and a copy', async () => {
    const base = '/api/admin/authentication-method-profiles';
    const refusal = {
      status: 400,
      body: {
        error: 'invalid_request',
        error_description: 'aws_admin_human_verification_settings_unsupported',
      },
    };
    const refuses = async (path: string, method: string, body: Json) => {
      const { result, records } = await recording(() => send(path, { method, body }));
      expect(result).toMatchObject(refusal);
      expect(records).toEqual([]);
    };
    const on = { [HUMAN_VERIFICATION]: true };
    await refuses(base, 'POST', { name: 'Checked', values: on });
    // As the console makes one: from all the values of the Default.
    const { values } = (await ok(`${base}/default`)).profile as Profile;
    expect(values[HUMAN_VERIFICATION]).toBe(false);
    const made = await ok(base, { body: { name: 'Checked', values } }, 201);
    const { id } = made.profile as Profile;
    await refuses(`${base}/${id}`, 'PUT', {
      name: 'Checked',
      version: 1,
      values: { ...values, ...on },
    });
    const next = { name: 'Renamed', version: 1, values: { ...values, [EMAIL_CODE]: true } };
    await ok(`${base}/${id}`, { method: 'PUT', body: next });
    await ok(`${base}/${id}`, { method: 'DELETE' }, 204);

    const shared = await new PlatformProfileRepository(context().admin, 'method').create(
      { name: `Shared ${randomUUID()}`, values: { [PASSKEY]: true } },
      'platform-admin'
    );
    if (shared.status !== 'created') throw new Error('platform_profile_not_created');
    const copy = `${base}/${shared.profile.id}`;
    await refuses(copy, 'PUT', { version: null, values: on });
    await ok(copy, { method: 'PUT', body: { version: null, values: { [PASSKEY]: true } } });
    await refuses(copy, 'PUT', { version: 1, values: on });
    await ok(copy, { method: 'DELETE' });
  }, 60_000);

  it('answers 404 to the settings it does not serve', async () => {
    for (const [method, path] of [
      ...['tenant', 'identity-mapping', 'plugin', 'dcr', 'log-storage', 'unknown'].map(
        (category) => ['PATCH', tenantPath(category)]
      ),
      ['PATCH', tenantPath('%6fauth')],
      ['PUT', tenantPath('oauth')],
      ['GET', `${tenantPath('oauth')}/history`],
      ['POST', '/api/admin/platform/authentication-method-profiles'],
      ['POST', '/api/admin/platform/session-profiles'],
    ])
      expect(
        await send(path, { method, ...(method === 'GET' ? {} : { body: {} }) }),
        `${method} ${path}`
      ).toMatchObject({
        status: 404,
        body: { error: 'not_found' },
      });
  });
}
