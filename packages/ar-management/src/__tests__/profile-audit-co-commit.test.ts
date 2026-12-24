// A tenant's named profiles and its copies of the platform's, where the deployment commits an admin
// change with its audit record in one batch (ADMIN_SETTINGS_AUDIT_CO_COMMIT): the real handlers and
// repository over the Admin stream on SQLite, whose adapter rolls a batch back when a statement's
// expectedRowsAffected does not hold, as the PostgreSQL adapter does. The audit record stands in as
// one row of a test table.
import { readCurrentStreamSql } from '../../../../test/helpers/migration-source.mjs';
// @ts-expect-error node:sqlite is available in the required runtime but this package omits Node types.
import { DatabaseSync as SqliteDatabase } from 'node:sqlite';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core';

interface Database {
  exec(sql: string): void;
  prepare(sql: string): {
    all(...params: unknown[]): unknown[];
    get(...params: unknown[]): unknown;
    run(...params: unknown[]): { changes: number | bigint };
  };
}
const DatabaseSync = SqliteDatabase as unknown as new (path: string) => Database;

const mocks = vi.hoisted(() => ({
  adapter: null as DatabaseAdapter | null,
  writeAfter: vi.fn(),
  prepare: vi.fn(),
  confirm: vi.fn(),
}));

vi.mock('../admin-shared', () => ({ writeAdminAuditLog: mocks.writeAfter }));
vi.mock('../admin-operation-audit', () => ({ prepareAdminOperationAudit: mocks.prepare }));
vi.mock('../routes/settings-v2/settings-support', () => ({ getSettingsManager: vi.fn() }));
vi.mock('../routes/settings-v2/tenant-settings-apply', () => ({
  applyTenantSettingsChange: vi.fn(),
  saveTenantSettingsTogether: vi.fn(),
}));
vi.mock('@authrim/ar-lib-core', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@authrim/ar-lib-core')>();
  type Next = () => Promise<void>;
  return {
    ...actual,
    requireDedicatedAdminDatabaseAdapter: vi.fn(() => mocks.adapter),
    readProfileSwitch: vi.fn(async () => true),
    flowsNameProfile: vi.fn(async () => false),
    createAuthContextFromHono: vi.fn(() => ({ coreAdapter: {} })),
    getRateLimitProfileAsync: vi.fn(async () => ({ profile: 'lenient' })),
    rateLimitMiddleware: () => async (_c: unknown, next: Next) => next(),
    getTenantIdFromContext: vi.fn(() => 'tenant-a'),
    adminAuthMiddleware:
      () => async (c: { set: (key: string, value: unknown) => void }, next: Next) => {
        c.set('adminAuth', {
          userId: 'admin-1',
          sessionId: 'sess-1',
          authMethod: 'session',
          actorType: 'human',
          roles: ['ar_tenant_admin'],
          globalRoles: [],
          permissions: [],
          globalPermissions: [],
          tenantScope: ['tenant-a'],
          tenantId: 'tenant-a',
        });
        await next();
      },
  };
});

import { PlatformProfileRepository, NamedProfileRepository } from '@authrim/ar-lib-core';
import { authenticationMethodProfilesRouter } from '../routes/admin-management/authentication-method-profiles';
import { sessionProfilesRouter } from '../routes/admin-management/session-profiles';
import { getSettingsManager } from '../routes/settings-v2/settings-support';

const ADMIN_MIGRATIONS = new URL('../../../../migrations/admin/d1/', import.meta.url);
const KINDS = [
  {
    kind: 'method' as const,
    router: authenticationMethodProfilesRouter,
    action: 'authentication_method.profile',
    resource: 'authentication_method_profile' as const,
    values: { 'authentication-methods.passkey.login_enabled': true },
  },
  {
    kind: 'session' as const,
    router: sessionProfilesRouter,
    action: 'session.profile',
    resource: 'session_profile' as const,
    values: { 'oauth.sso_enabled': true },
  },
];

let db: Database;
let batches: PreparedStatement[][];
/** Runs once, just before the next batch: another request's change in between. */
let between: (() => void) | null;

function adapterOver(database: Database): DatabaseAdapter {
  const bind = (params: unknown[] = []) => params.map((value) => value ?? null);
  return {
    query: async (sql: string, params?: unknown[]) => database.prepare(sql).all(...bind(params)),
    queryOne: async (sql: string, params?: unknown[]) =>
      database.prepare(sql).get(...bind(params)) ?? null,
    execute: async (sql: string, params?: unknown[]) => ({
      rowsAffected: Number(database.prepare(sql).run(...bind(params)).changes),
      success: true,
    }),
    batch: async (statements: PreparedStatement[]) => {
      between?.();
      between = null;
      batches.push(statements);
      database.exec('BEGIN');
      try {
        for (const { sql, params, expectedRowsAffected } of statements) {
          const changed = Number(database.prepare(sql).run(...bind(params)).changes);
          if (expectedRowsAffected !== undefined && changed !== expectedRowsAffected)
            throw new Error('database_batch_rows_affected_mismatch');
        }
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      return [];
    },
  } as unknown as DatabaseAdapter;
}

const audited = () =>
  (db.prepare('SELECT entry FROM test_audit ORDER BY rowid').all() as Array<{ entry: string }>).map(
    ({ entry }) => JSON.parse(entry) as Record<string, unknown>
  );
const rows = () =>
  db.prepare('SELECT * FROM settings_documents ORDER BY id').all() as Array<
    Record<string, unknown>
  >;

beforeEach(() => {
  db = new DatabaseSync(':memory:');
  for (const sql of readCurrentStreamSql(ADMIN_MIGRATIONS)) db.exec(sql);
  db.exec('CREATE TABLE test_audit (entry TEXT NOT NULL)');
  batches = [];
  between = null;
  mocks.adapter = adapterOver(db);
  mocks.writeAfter.mockReset().mockResolvedValue('audit-after');
  mocks.confirm.mockReset().mockResolvedValue(undefined);
  mocks.prepare.mockReset().mockImplementation(async (_c: unknown, input: unknown) => ({
    id: 'audit-1',
    statements: [
      {
        sql: 'INSERT INTO test_audit (entry) VALUES (?)',
        params: [JSON.stringify(input)],
        expectedRowsAffected: 1,
      },
    ],
    confirm: mocks.confirm,
  }));
});

describe.each(KINDS)('$kind profiles with co-committed audits', (subject) => {
  const { action, resource, values } = subject;
  const call = (method: string, path: string, body?: unknown, env: object = CO_COMMIT) =>
    subject.router.request(
      path,
      {
        method,
        ...(body === undefined
          ? {}
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      },
      env
    );
  const CO_COMMIT = { ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled' };
  const create = async (name: string) => {
    const response = await call('POST', '/', { name, values });
    expect(response.status).toBe(201);
    return (await response.json<{ profile: { id: string } }>()).profile.id;
  };
  const platformProfile = async () => {
    const created = await new PlatformProfileRepository(
      mocks.adapter as DatabaseAdapter,
      subject.kind
    ).create({ name: 'Shared', values }, 'platform-admin');
    if (created.status !== 'created') throw new Error('platform profile not created');
    return created.profile.id;
  };

  it('commits create, update and delete each with its own record in one batch', async () => {
    const id = await create('Members');
    const updated = await call('PUT', `/${id}`, { name: 'Staff', version: 1, values: {} });
    expect(updated.status).toBe(200);
    expect(await updated.json()).toMatchObject({
      profile: { id, name: 'Staff', values: {}, version: 2, is_system: false, scope: 'tenant' },
    });
    expect(await (await call('GET', `/${id}`)).json()).toMatchObject({
      profile: { id, name: 'Staff', values: {}, version: 2, created_by: 'admin-1' },
    });
    expect((await call('DELETE', `/${id}`)).status).toBe(204);
    expect(rows()).toEqual([]);

    const common = { resourceType: resource, resourceId: id, result: 'success' };
    expect(audited()).toEqual([
      { ...common, action: `${action}.created`, metadata: { name: 'Members' } },
      { ...common, action: `${action}.updated`, metadata: { name: 'Staff', version: 2 } },
      { ...common, action: `${action}.deleted`, metadata: { name: 'Staff' } },
    ]);
    // A create also commits with the fence of the tenant's creates.
    expect(batches.map((batch) => batch.map((item) => item.expectedRowsAffected))).toEqual([
      [1, 1, 1],
      [1, 1],
      [1, 1],
    ]);
    expect(mocks.confirm).toHaveBeenCalledTimes(3);
    expect(mocks.writeAfter).not.toHaveBeenCalled();
  });

  it('answers a taken name and a reached limit as before, with nothing recorded', async () => {
    const first = await create('Members');
    const second = await create('Guests');
    const taken = await call('POST', '/', { name: ' MEMBERS ', values });
    expect([taken.status, await taken.json()]).toEqual([409, { error: 'profile_name_taken' }]);
    const renamed = await call('PUT', `/${second}`, { name: 'members', version: 1, values });
    expect([renamed.status, await renamed.json()]).toEqual([409, { error: 'profile_name_taken' }]);
    expect(first).not.toBe(second);
    for (let index = 2; index < 50; index += 1) await create(`Profile ${index}`);
    const full = await call('POST', '/', { name: 'One more', values });
    expect([full.status, await full.json()]).toEqual([409, { error: 'profile_limit_reached' }]);
    expect(rows()).toHaveLength(50);
    expect(audited()).toHaveLength(50);
  });

  const fenceKey = { scopeId: 'tenant-a', name: `profile_create:${resource}` };
  /** What another create of the tenant leaves when it commits, with a profile of that name. */
  const otherCreate = (name: string) => () => {
    db.prepare(
      `UPDATE admin_coordination_state SET epoch_or_version = epoch_or_version + 1
        WHERE scope_id = ? AND state_key = ?`
    ).run(fenceKey.scopeId, `settings_fence:${fenceKey.name}`);
    const { sql, params = [] } = new NamedProfileRepository(
      mocks.adapter as DatabaseAdapter,
      resource
    ).createStatement('tenant-a', `other-${name}`, { name, values }, null, 1);
    db.prepare(sql).run(...params);
  };

  it('tries a create again when another one committed first, from a fresh count', async () => {
    between = otherCreate('Guests');
    await create('Members');
    expect(rows()).toHaveLength(2);
    expect(batches).toHaveLength(2);
    expect(audited()).toHaveLength(1);
    // The name the other one took, and the last place it took, are answered as such.
    between = otherCreate('Staff');
    const taken = await call('POST', '/', { name: 'Staff', values });
    expect([taken.status, await taken.json()]).toEqual([409, { error: 'profile_name_taken' }]);
    for (let index = 3; index < 49; index += 1) await create(`Profile ${index}`);
    expect(rows()).toHaveLength(49);
    between = otherCreate('Last');
    const full = await call('POST', '/', { name: 'One more', values });
    expect([full.status, await full.json()]).toEqual([409, { error: 'profile_limit_reached' }]);
    expect(rows()).toHaveLength(50);
  });

  it('answers a conflict to try again when other creates keep committing first', async () => {
    let others = 0;
    const next = () => {
      others += 1;
      otherCreate(`Other ${others}`)();
      queueMicrotask(() => (between = next));
    };
    between = next;
    const busy = await call('POST', '/', { name: 'Members', values });
    between = null;
    expect([busy.status, await busy.json()]).toEqual([
      409,
      {
        error: 'conflict',
        error_description: 'Other profiles were created at the same moment; try again',
      },
    ]);
    expect(others).toBe(3);
    expect(rows()).toHaveLength(3);
    expect(audited()).toEqual([]);
    expect(mocks.confirm).not.toHaveBeenCalled();
  });

  it('answers a stale version and a missing profile, read before or after the batch', async () => {
    const id = await create('Members');
    const update = (version: number) =>
      call('PUT', `/${id}`, { name: 'Members', version, values: {} });
    const stale = await update(7);
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: 'conflict', current_version: 1 });

    between = () => db.exec(`UPDATE settings_documents SET revision = 5 WHERE id = '${id}'`);
    const raced = await update(1);
    expect(raced.status).toBe(409);
    expect(await raced.json()).toMatchObject({ error: 'conflict', current_version: 5 });

    const remove = () => db.exec(`DELETE FROM settings_documents WHERE id = '${id}'`);
    between = remove;
    expect((await call('DELETE', `/${id}`)).status).toBe(404);
    expect((await update(5)).status).toBe(404);
    expect(audited()).toHaveLength(1);
    expect(mocks.confirm).toHaveBeenCalledTimes(1);
  });

  it('changes nothing when the record cannot be prepared or written', async () => {
    const id = await create('Members');
    const base = await platformProfile();
    const before = rows();
    const attempts = [
      () => call('POST', '/', { name: 'Guests', values }),
      () => call('PUT', `/${id}`, { name: 'Staff', version: 1, values: {} }),
      () => call('DELETE', `/${id}`),
      () => call('PUT', `/${base}`, { version: null, values: {} }),
    ];
    const working = mocks.prepare.getMockImplementation();
    const failures = [
      () => mocks.prepare.mockRejectedValue(new Error('log_store_unavailable')),
      () =>
        mocks.prepare.mockResolvedValue({
          id: 'audit-2',
          // A record that would be skipped: no row.
          statements: [
            {
              sql: 'INSERT INTO test_audit (entry) SELECT ? WHERE 1 = 0',
              params: ['{}'],
              expectedRowsAffected: 1,
            },
          ],
          confirm: mocks.confirm,
        }),
    ];
    for (const fail of failures) {
      for (const attempt of attempts) {
        fail();
        expect((await attempt()).status).toBe(500);
        expect(rows()).toEqual(before);
      }
    }
    if (working) mocks.prepare.mockImplementation(working);
    expect(audited()).toHaveLength(1);
  });

  it('tries a change once more when what rolled it back is gone by the time it is read', async () => {
    const ids: string[] = [];
    for (let index = 0; index < 50; index += 1) ids.push(await create(`Profile ${index}`));
    // Another request deletes a profile between the rolled-back create and the read of why.
    const adapter = mocks.adapter as DatabaseAdapter;
    const batch = adapter.batch.bind(adapter);
    let failed = 0;
    adapter.batch = async (statements, options) => {
      try {
        return await batch(statements, options);
      } catch (error) {
        failed += 1;
        if (failed === 1)
          db.prepare('DELETE FROM settings_documents WHERE id = ?').run(ids[0] ?? '');
        throw error;
      }
    };
    const created = await call('POST', '/', { name: 'One more', values });
    expect(created.status).toBe(201);
    expect(failed).toBe(1);
    expect(rows()).toHaveLength(50);
    expect(audited()).toHaveLength(51);
  });

  it('commits the changes of a platform profile’s copy with their records', async () => {
    const id = await platformProfile();
    const made = await call('PUT', `/${id}`, { version: null, values: {} });
    expect(made.status).toBe(200);
    expect(await made.json()).toMatchObject({ profile: { id, version: 1, values: {} } });
    const again = await call('PUT', `/${id}`, { version: null, values });
    expect(again.status).toBe(409);
    expect(await again.json()).toMatchObject({ error: 'conflict', current_version: 1 });
    expect((await call('PUT', `/${id}`, { version: 1, values })).status).toBe(200);

    between = () =>
      db.exec('UPDATE settings_documents SET revision = 9 WHERE base_profile_id IS NOT NULL');
    const raced = await call('PUT', `/${id}`, { version: 2, values: {} });
    expect(raced.status).toBe(409);
    expect(await raced.json()).toMatchObject({ current_version: 9 });

    const removed = await call('DELETE', `/${id}`);
    expect(removed.status).toBe(200);
    expect(await removed.json()).toMatchObject({ profile: { id, version: null } });
    expect((await call('DELETE', `/${id}`)).status).toBe(404);

    const common = { resourceType: resource, resourceId: id, result: 'success' };
    const metadata = { scope: 'tenant_override', platform_profile_id: id, base_version: 1 };
    expect(audited()).toEqual([
      {
        ...common,
        action: `${action}.override_created`,
        metadata: { ...metadata, platform_version: 1, version: 1 },
        after: { values: {} },
      },
      {
        ...common,
        action: `${action}.override_updated`,
        metadata: { ...metadata, platform_version: 1, version: 2 },
        after: { values },
      },
      {
        ...common,
        action: `${action}.override_removed`,
        metadata: { ...metadata, platform_found: true, version: 9 },
        before: { values },
      },
    ]);
  });

  it('answers a copy made or removed in between', async () => {
    const id = await platformProfile();
    const repo = new NamedProfileRepository(mocks.adapter as DatabaseAdapter, resource);
    const copy = repo.createOverrideStatement(
      'tenant-a',
      'copy-1',
      { id, name: 'Shared', version: 1 },
      values,
      null,
      1
    );
    between = () => void db.prepare(copy.sql).run(...(copy.params ?? []));
    const raced = await call('PUT', `/${id}`, { version: null, values: {} });
    expect(raced.status).toBe(409);
    expect(await raced.json()).toMatchObject({ current_version: 1 });
    between = () => db.exec("DELETE FROM settings_documents WHERE id = 'copy-1'");
    expect((await call('DELETE', `/${id}`)).status).toBe(404);
    expect(audited()).toEqual([]);
  });

  it('writes the record after the change where the switch is not set', async () => {
    const send = (method: string, path: string, body?: unknown) => call(method, path, body, {});
    const created = await send('POST', '/', { name: 'Members', values });
    expect(created.status).toBe(201);
    const { profile } = await created.json<{ profile: { id: string } }>();
    // A record that is not written does not undo the change.
    mocks.writeAfter.mockResolvedValue(null);
    expect(
      (await send('PUT', `/${profile.id}`, { name: 'Staff', version: 1, values })).status
    ).toBe(200);
    expect((await send('DELETE', `/${profile.id}`)).status).toBe(204);
    const base = await platformProfile();
    expect((await send('PUT', `/${base}`, { version: null, values })).status).toBe(200);
    expect((await send('DELETE', `/${base}`)).status).toBe(200);
    expect(
      mocks.writeAfter.mock.calls.map((args) => (args[1] as { action: string }).action)
    ).toEqual(
      ['created', 'updated', 'deleted', 'override_created', 'override_removed'].map(
        (name) => `${action}.${name}`
      )
    );
    expect(batches).toEqual([]);
    expect(mocks.prepare).not.toHaveBeenCalled();
  });

  it('refuses every change for a switch value it does not know', async () => {
    const response = await call(
      'POST',
      '/',
      { name: 'Members', values },
      {
        ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'yes',
      }
    );
    expect(response.status).toBe(500);
    expect(rows()).toEqual([]);
  });
});

describe('human verification settings in method profiles', () => {
  const LOGIN = 'authentication-methods.human_verification.login_enabled';
  const PASSKEY = 'authentication-methods.passkey.login_enabled';
  const PROVIDER = 'authentication-methods.human_verification.provider';
  /** The tenant's Default methods. */
  const DEFAULTS = { [LOGIN]: false, [PROVIDER]: 'the-provider', [PASSKEY]: true };
  beforeEach(() => {
    vi.mocked(getSettingsManager).mockReturnValue({
      getAll: async () => ({ version: 'v1', values: DEFAULTS, sources: {} }),
    } as unknown as ReturnType<typeof getSettingsManager>);
  });
  const RESTRICTED = { ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS: 'refuse_changes' };
  const CO_COMMIT = { ADMIN_SETTINGS_AUDIT_CO_COMMIT: 'enabled' };
  const call = (method: string, path: string, body: unknown, env: object) =>
    authenticationMethodProfilesRouter.request(
      path,
      {
        method,
        ...(body === undefined
          ? {}
          : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }),
      },
      env
    );
  const refused = async (response: Response) => {
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      error: 'invalid_request',
      error_description: 'aws_admin_human_verification_settings_unsupported',
    });
  };
  /** A profile saved where nothing restricts it. */
  const saved = async (values: object, name = 'Members') => {
    const response = await call('POST', '/', { name, values }, {});
    expect(response.status).toBe(201);
    return (await response.json<{ profile: { id: string } }>()).profile.id;
  };
  const shared = async (values: Record<string, unknown>) => {
    const created = await new PlatformProfileRepository(
      mocks.adapter as DatabaseAdapter,
      'method'
    ).create({ name: 'Shared', values }, 'platform-admin');
    if (created.status !== 'created') throw new Error('platform profile not created');
    return created.profile.id;
  };

  describe.each([
    ['with co-committed audits', { ...RESTRICTED, ...CO_COMMIT }],
    ['with the audit written after', RESTRICTED],
  ])('%s', (_label, env) => {
    it('refuses a new profile that names one the Default does not hold so', async () => {
      const create = (name: string, values: object) => call('POST', '/', { name, values }, env);
      await refused(await create('New', { [LOGIN]: true, [PASSKEY]: true }));
      // Not a value the Default has.
      await refused(await create('New', { [PROVIDER]: 'another-provider' }));
      expect(rows()).toEqual([]);
      expect((await create('None', { [PASSKEY]: true })).status).toBe(201);
      // As made from the Default, with all its values.
      expect((await create('Copy', { ...DEFAULTS, [PASSKEY]: false })).status).toBe(201);
    });

    it('refuses an update that changes, adds or leaves one out, and passes the rest', async () => {
      const id = await saved({ [LOGIN]: true });
      const plain = await saved({}, 'Plain');
      const before = rows();
      const put = (target: string, version: number, values: object) =>
        call('PUT', `/${target}`, { name: 'Staff', version, values }, env);
      await refused(await put(id, 1, { [LOGIN]: false }));
      await refused(await put(id, 1, { [PASSKEY]: true }));
      await refused(await put(plain, 1, { [LOGIN]: false }));
      expect(rows()).toEqual(before);
      // What the update answers itself stays its answer.
      expect((await put(id, 7, { [LOGIN]: false })).status).toBe(409);
      expect((await put('absent', 1, { [LOGIN]: false })).status).toBe(404);
      expect((await put(id, 1, { [LOGIN]: true, [PASSKEY]: true })).status).toBe(200);
      expect((await call('DELETE', `/${id}`, undefined, env)).status).toBe(204);
    });

    it('refuses such a change in a tenant’s copy, made or changed', async () => {
      const id = await shared({ [PASSKEY]: true });
      const put = (version: number | null, values: object, as: object = env) =>
        call('PUT', `/${id}`, { version, values }, as);
      const before = rows();
      await refused(await put(null, { [LOGIN]: true }));
      expect(rows()).toEqual(before);
      expect((await put(null, { [PASSKEY]: false })).status).toBe(200);
      await refused(await put(1, { [LOGIN]: true }));
      expect((await put(null, { [LOGIN]: true })).status).toBe(409);
      // One saved before the restriction: its own values are what it holds.
      expect((await put(1, { [LOGIN]: true }, {})).status).toBe(200);
      await refused(await put(2, {}));
      expect((await put(2, { [LOGIN]: true, [PASSKEY]: true })).status).toBe(200);
      expect((await call('DELETE', `/${id}`, undefined, env)).status).toBe(200);
    });
  });

  it('does not save over a copy removed and made again since it was decided on', async () => {
    const env = { ...RESTRICTED, ...CO_COMMIT };
    const id = await shared({ [PASSKEY]: true });
    const put = (version: number | null, values: object, as: object = env) =>
      call('PUT', `/${id}`, { version, values }, as);
    // A copy from before the restriction, holding a human verification value.
    expect((await put(null, { [LOGIN]: true }, {})).status).toBe(200);
    // Between the decision and the save, another request removes it and makes a plain one: the
    // same version again, another copy.
    between = () => {
      db.prepare('DELETE FROM settings_documents WHERE base_profile_id = ?').run(id);
      const { sql, params = [] } = new NamedProfileRepository(
        mocks.adapter as DatabaseAdapter,
        'authentication_method_profile'
      ).createOverrideStatement(
        'tenant-a',
        'another-copy',
        { id, name: 'Shared', version: 1 },
        {},
        null,
        1
      );
      db.prepare(sql).run(...params.map((value) => value ?? null));
    };
    const response = await put(1, { [LOGIN]: true, [PASSKEY]: false });
    expect(response.status).toBe(409);
    const copy = rows().find((row) => row.base_profile_id === id);
    expect([copy?.id, copy?.document_json]).toEqual(['another-copy', '{}']);
  });

  it('compares a new copy with the values the platform profile holds', async () => {
    const id = await shared({ [LOGIN]: true });
    const put = (values: object) => call('PUT', `/${id}`, { version: null, values }, RESTRICTED);
    await refused(await put({}));
    expect((await put({ [LOGIN]: true })).status).toBe(200);
  });

  it.each([{}, CO_COMMIT])('saves them where nothing restricts it (%j)', async (env) => {
    const made = await call('POST', '/', { name: 'New', values: { [LOGIN]: true } }, env);
    expect(made.status).toBe(201);
    const { id } = (await made.json<{ profile: { id: string } }>()).profile;
    const update = { name: 'New', version: 1, values: { [LOGIN]: false } };
    expect((await call('PUT', `/${id}`, update, env)).status).toBe(200);
    const copied = await shared({});
    const copy = { version: null, values: { [LOGIN]: true } };
    expect((await call('PUT', `/${copied}`, copy, env)).status).toBe(200);
  });

  it('writes nothing for a restriction it does not know', async () => {
    const id = await saved({});
    const copied = await shared({});
    const before = rows();
    const env = { ADMIN_HUMAN_VERIFICATION_SETTINGS_RESTRICTIONS: 'other' };
    for (const [method, path, body] of [
      ['POST', '/', { name: 'New', values: {} }],
      ['PUT', `/${id}`, { name: 'New', version: 1, values: {} }],
      ['PUT', `/${copied}`, { version: null, values: {} }],
    ] as const)
      expect((await call(method, path, body, env)).status, `${method} ${path}`).toBe(500);
    expect(rows()).toEqual(before);
  });

  it('has nothing to refuse in a session profile, which cannot hold them', async () => {
    const response = await sessionProfilesRouter.request(
      '/',
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'New', values: { [LOGIN]: true } }),
      },
      {}
    );
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({
      rejected: { [LOGIN]: 'Not a session profile setting' },
    });
  });
});
