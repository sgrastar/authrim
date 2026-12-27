// What the admin console's attribute mapping pages save, over the HTTP runtime of a fresh
// environment, for the SQLite and the PostgreSQL test of it: a set, a connection's incoming mapping
// and the test users, each with the audit record and the fence of the sign-ins in the commit of its
// change. A save that would stop a tenant's sign-in is refused, and one decided under a fence that
// moved is not made. Its own SQL runs on both engines. Not a test file itself.
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import {
  applyOIDCIdentityMapping,
  type Env,
  type KeyRuntimePorts,
  type PreparedStatement,
} from '@authrim/ar-lib-core';
import { MAPPING_HASH_SECRET_REF } from '@authrim/ar-lib-core/services/mapping-hash-ref';
import { DatabaseSettingsCanonicalStore } from '@authrim/ar-lib-core/services/settings-canonical-store';
import { generateVersion } from '@authrim/ar-lib-core/utils/settings-manager';
import { createAwsIdentityMappingReadPorts } from '../tenant/identity-mapping-ports';
import { addHashedMapping, addSaltedMapping } from './resource-server-mapping';
import { type AdminRequest, sendAdminRequest } from './service-flow-screen-pages';
import type { SettingsPagesContext } from './settings-profile-pages';
import type { SignInChangeContext } from './sign-in-change-pages';

type Json = Record<string, unknown>;
interface Content extends Json {
  rules: Array<Json & { transforms?: unknown }>;
}
type Answer = Awaited<ReturnType<typeof sendAdminRequest>>;

const MAPPING = '/api/admin/identity-mapping';
const FENCE = 'settings_fence:sign_in_settings';
const EMAIL = 'person@example.test';
/** The tables a mapping is kept in: what a save that is not made leaves as it was. */
const MAPPING_TABLES = [
  'field_mapping_sets',
  'field_mapping_versions',
  'identity_mapping_reviews',
] as const;

const STOPS_SIGN_IN = {
  status: 400,
  body: {
    error: 'invalid_request',
    error_description: 'aws_admin_change_would_stop_sign_in',
    reason: 'aws_tenant_identity_mapping_dependency_unavailable',
  },
};

/** A runtime of its own over connections of its own to the same databases. */
export interface SecondRuntime extends Pick<SettingsPagesContext, 'app' | 'commits'> {
  close(): Promise<void>;
}

export interface MappingWritesContext extends SignInChangeContext {
  /** Reads the tenants' key state, with no cache. */
  keys: Pick<KeyRuntimePorts, 'getSecret'>;
  second(): SecondRuntime;
}

/** `content` with the steps of the first rule of `other`. */
const withStepOf = (content: Content, other: Content): Content => ({
  ...content,
  rules: content.rules.map((rule) => ({ ...rule, transforms: other.rules[0]?.transforms })),
});

const writesTo = (table: string) => (statements: PreparedStatement[]) =>
  statements.some(({ sql }) => new RegExp(`^\\s*(INSERT INTO|DELETE FROM) ${table}\\b`).test(sql));
const audited = writesTo('admin_audit_log');
const deletesSet = writesTo('field_mapping_sets');

/** Registers the tests, over tenants of their own; `context` is read when each test runs. */
export function testIdentityMappingWrites(context: () => MappingWritesContext): void {
  const tenantId = 'maps';
  const hashedSet = 'set-hashed-maps';
  const PLATFORM_SET = 'set-hashed-platform';
  let hashed: unknown;
  let salted: unknown;
  let clientId = '';

  const newKey = () => ({ 'idempotency-key': randomUUID() });
  const send = (
    path: string,
    init: Omit<AdminRequest, 'cookie'> = {},
    app: SettingsPagesContext['app'] = context().app
  ) => sendAdminRequest(app, path, { tenantId, ...init, cookie: context().cookie });
  async function ok(path: string, init: Parameters<typeof send>[1] = {}, status = 200) {
    const answer = await send(path, init);
    expect(answer.status, `${path}: ${JSON.stringify(answer.body)}`).toBe(status);
    return answer.body;
  }
  const save = (
    setId: string,
    body: Json,
    headers: Record<string, string> = newKey(),
    app?: SettingsPagesContext['app']
  ) =>
    send(
      `${MAPPING}/sets/${setId}`,
      { method: 'PUT', body: { display_name: `Set ${setId}`, ...body }, headers },
      app
    );
  const create = (key: string, body: Json, headers = newKey()) =>
    send(`${MAPPING}/sets`, {
      body: { display_name: key, field_mapping_key: key, ...body },
      headers,
    });
  const remove = (setId: string, headers = newKey()) =>
    send(`${MAPPING}/sets/${setId}`, { method: 'DELETE', headers });
  const idOf = (answer: Answer, status = 201) => {
    expect(answer.status, JSON.stringify(answer.body)).toBe(status);
    return answer.body.id as string;
  };
  /** A set of the tenant that is in use for no app. */
  const spare = async (name: string) =>
    idOf(await create(`${name}-${randomUUID()}`, { content: hashed }));

  const fence = async () => {
    const row = await context().admin.queryOne<{ epoch: number | string }>(
      'SELECT epoch_or_version AS epoch FROM admin_coordination_state WHERE state_key = ?',
      [FENCE]
    );
    return Number(row?.epoch ?? 0);
  };
  const moveFence = async () => {
    await context().admin.execute(
      `UPDATE admin_coordination_state SET epoch_or_version = epoch_or_version + 1
        WHERE state_key = ?`,
      [FENCE]
    );
  };
  const rows = async () =>
    Object.fromEntries(
      await Promise.all(
        MAPPING_TABLES.map(async (table) => [
          table,
          (await context().admin.query<Json>(`SELECT * FROM ${table}`))
            .map((row) => JSON.stringify(row))
            .sort(),
        ])
      )
    ) as Record<string, string[]>;
  const records = async () =>
    (
      (await ok('/api/admin/admin-audit-log?limit=100')).items as Array<Record<string, string>>
    ).filter((item) => /^identity_mapping\./u.test(item.action));

  /** The audit records and the moves of the fence `run` leaves. */
  async function leaving<T>(run: () => Promise<T>) {
    const known = new Set((await records()).map(({ id }) => id));
    const epoch = await fence();
    const result = await run();
    const added = (await records()).filter(({ id }) => !known.has(id));
    return {
      result,
      moved: (await fence()) - epoch,
      records: added.map((item) => `${item.action} ${item.resource_id} ${item.result}`).sort(),
    };
  }
  async function changesNothing(call: () => Promise<Answer>): Promise<Answer> {
    const before = await rows();
    const { result, records: made } = await leaving(call);
    expect(await rows()).toEqual(before);
    expect(made.filter((record) => record.endsWith(' success'))).toEqual([]);
    return result;
  }

  /** Runs `call`; the audit record of the first batch `when` accepts cannot be written. */
  async function withoutAudit(
    call: () => Promise<Answer>,
    when: (statements: PreparedStatement[]) => boolean,
    then: () => Promise<void> | void = () => undefined
  ): Promise<Answer> {
    const { admin, commits } = context();
    let taken = '';
    commits.before(
      async (statements) => {
        // Its receipt's ID already belongs to another record, which the insert refuses.
        const receipt = statements.find(({ sql }) => sql.startsWith('INSERT INTO admin_audit_log'));
        taken = String(receipt?.params?.[0]);
        await admin.execute(
          `INSERT INTO admin_audit_log
             (id, tenant_id, event_kind, action, result, receipt_hmac, created_at)
           VALUES (?, ?, 'receipt', 'audit.receipt', 'recorded', ?, 1)`,
          [taken, tenantId, '0'.repeat(64)]
        );
        await then();
      },
      (statements) => audited(statements) && when(statements)
    );
    try {
      return await call();
    } finally {
      expect(taken).not.toBe('');
      await admin.execute('DELETE FROM admin_audit_log WHERE id = ?', [taken]);
    }
  }
  /** Runs `test` with a second runtime, over connections of its own. */
  async function withSecond(test: (second: SecondRuntime) => Promise<void>): Promise<void> {
    const second = context().second();
    try {
      await test(second);
    } finally {
      await second.close();
    }
  }
  const removeOver = ({ app }: SecondRuntime, setId: string) =>
    send(`${MAPPING}/sets/${setId}`, { method: 'DELETE', headers: newKey() }, app);
  /**
   * A delete over `second` that has looked at the set, and at what names it, once `looked` is
   * settled; its batch is applied after `proceed`.
   */
  function pausedDelete(second: SecondRuntime, setId: string) {
    let proceed: () => void = () => undefined;
    const go = new Promise<void>((resolve) => (proceed = resolve));
    let answer: Promise<Answer> = Promise.reject(new Error('delete_not_started'));
    answer.catch(() => undefined);
    const looked = new Promise<void>((resolve) => {
      second.commits.before(async () => {
        resolve();
        await go;
      }, deletesSet);
      answer = removeOver(second, setId);
      void answer.finally(resolve);
    });
    return { looked, proceed, answer: () => answer };
  }
  const revisionOf = async (setId: string) => {
    const row = await context().admin.queryOne<{ revision: number | string }>(
      'SELECT revision FROM field_mapping_sets WHERE tenant_id = ? AND id = ?',
      [tenantId, setId]
    );
    return row ? Number(row.revision) : null;
  };
  const ofMapping = (statements: PreparedStatement[]) =>
    statements.some(({ sql }) => /field_mapping_sets|identity_mapping_reviews/u.test(sql));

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
  const bind = (selection: Json) =>
    ok(`/api/admin/clients/${clientId}`, {
      method: 'PUT',
      body: { identity_mapping: selection },
      headers: newKey(),
    });

  beforeAll(async () => {
    const { admin, createTenant, completeTenant } = context();
    await createTenant(tenantId);
    await completeTenant?.(tenantId);
    await addHashedMapping(admin, { id: 'hashed-maps', tenantId });
    await addSaltedMapping(admin, { id: 'salted-maps', tenantId });
    await addHashedMapping(admin, { id: 'hashed-platform', tenantId: 'platform' });
    // Its output source lets a sign-in release its subject besides the email address.
    const surfaces = ['id_token', 'userinfo'];
    await admin.execute(
      `UPDATE mapping_profile_versions SET schema_json = ?
        WHERE tenant_id = 'platform' AND id = 'profile-hashed-platform-v1'`,
      [
        JSON.stringify({
          destinationType: 'oidc',
          claims: [
            { claimName: 'sub', surfaces, required: true },
            { claimName: 'email', surfaces, requiredScopes: ['email'], classification: 'pii' },
          ],
        }),
      ]
    );
    ({ content: hashed } = await ok(`${MAPPING}/sets/${hashedSet}`));
    // The same rules and output source, with the step of the other set.
    const other = (await ok(`${MAPPING}/sets/set-salted-maps`)).content as Content;
    salted = withStepOf(hashed as Content, other);
    const created = await ok(
      '/api/admin/clients',
      {
        body: {
          client_name: 'App of the mappings',
          redirect_uris: ['https://rp.example.test/callback'],
          grant_types: ['authorization_code'],
          token_endpoint_auth_method: 'client_secret_basic',
          enabled: false,
        },
        headers: newKey(),
      },
      201
    );
    clientId = (created.client as { client_id: string }).client_id;
    await bind({ fieldMappingSetId: hashedSet });
  }, 60_000);

  describe('a set', () => {
    it('is created, saved and deleted, each with its record and the fence in one commit', async () => {
      const created = await leaving(() => create('of-email', { content: hashed }));
      const setId = idOf(created.result);
      expect(created).toMatchObject({
        moved: 1,
        records: [`identity_mapping.set.saved ${setId} success`],
      });
      // A hash step: the tenant has the key it is made with.
      expect(
        await context().keys.getSecret({ tenantId, secretRef: MAPPING_HASH_SECRET_REF })
      ).not.toBeNull();

      const version = created.result.body.content_version as string;
      const saved = await leaving(() =>
        save(
          setId,
          { content: hashed, display_name: 'Renamed' },
          { ...newKey(), 'if-match': `"${version}"` }
        )
      );
      expect(saved).toMatchObject({
        result: { status: 200, body: { display_name: 'Renamed', enabled: true } },
        moved: 1,
        records: [`identity_mapping.set.saved ${setId} success`],
      });
      expect(
        (await save(setId, { content: hashed }, { ...newKey(), 'if-match': `"${version}"` })).status
      ).toBe(409);

      const off = await leaving(() => save(setId, { content: hashed, enabled: false }));
      expect(off).toMatchObject({
        result: { status: 200, body: { enabled: false } },
        moved: 1,
        records: [`identity_mapping.set.saved ${setId} success`],
      });
      // No sign-in is judged by a set that stays off: its record is committed, the fence rests.
      expect(await leaving(() => save(setId, { content: hashed, enabled: false }))).toMatchObject({
        result: { status: 200 },
        moved: 0,
        records: [`identity_mapping.set.saved ${setId} success`],
      });
      expect(await leaving(() => save(setId, { content: hashed }))).toMatchObject({ moved: 1 });

      const deleted = await leaving(() => remove(setId));
      expect(deleted).toMatchObject({
        result: { status: 200, body: { id: setId, deleted: true } },
        moved: 1,
        records: [`identity_mapping.set.deleted ${setId} success`],
      });
      await ok(`${MAPPING}/sets/${setId}`, {}, 404);
    }, 60_000);

    it('is created off, and deleted, with its record and without the fence', async () => {
      const created = await leaving(() => create('kept-off', { content: hashed, enabled: false }));
      const setId = idOf(created.result);
      expect(created).toMatchObject({
        moved: 0,
        records: [`identity_mapping.set.saved ${setId} success`],
      });
      expect(await leaving(() => remove(setId))).toMatchObject({
        result: { status: 200 },
        moved: 0,
        records: [`identity_mapping.set.deleted ${setId} success`],
      });
    });

    it('answers a repeated request with the kept answer, and makes nothing again', async () => {
      const key = newKey();
      const first = await create('repeated', { content: hashed }, key);
      const setId = idOf(first);
      const again = await leaving(() => create('repeated', { content: hashed }, key));
      expect(again).toMatchObject({
        result: { status: 201, body: first.body },
        moved: 0,
        records: [],
      });
      for (const call of [
        (headers: typeof key) => save(setId, { content: hashed }, headers),
        (headers: typeof key) => remove(setId, headers),
      ]) {
        const headers = newKey();
        const answer = await call(headers);
        expect(answer.status, JSON.stringify(answer.body)).toBe(200);
        expect(await leaving(() => call(headers))).toMatchObject({
          result: { status: 200, body: answer.body },
          moved: 0,
          records: [],
        });
      }
    });

    it('is not changed when its record cannot be written', async () => {
      const setId = await spare('unrecorded');
      const offId = idOf(await create('unrecorded-off', { content: hashed, enabled: false }));
      const calls: Array<[string, () => Promise<Answer>]> = [
        ['create', () => create('never-made', { content: hashed })],
        ['create off', () => create('never-made', { content: hashed, enabled: false })],
        ['save', () => save(setId, { content: hashed, display_name: 'Never' })],
        ['switch off', () => save(setId, { content: hashed, enabled: false })],
        ['save off', () => save(offId, { content: hashed, enabled: false })],
        ['delete', () => remove(setId)],
      ];
      for (const [name, call] of calls) {
        const epoch = await fence();
        const answer = await changesNothing(() => withoutAudit(call, ofMapping));
        expect(answer.status, name).toBeGreaterThanOrEqual(500);
        expect(await fence(), name).toBe(epoch);
      }
      expect((await remove(setId)).status).toBe(200);
      expect((await remove(offId)).status).toBe(200);
    }, 60_000);

    it('is not kept off when its record cannot be written in the millisecond it was created', async () => {
      const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
      try {
        const answer = await changesNothing(() =>
          withoutAudit(() => create('never-made', { content: hashed, enabled: false }), ofMapping)
        );
        expect(answer.status).toBeGreaterThanOrEqual(500);
      } finally {
        clock.mockRestore();
      }
    });

    it('is not changed under a fence that moved after the save was decided', async () => {
      const setId = await spare('overtaken');
      const offId = await spare('overtaken-off');
      let madeId = '';
      for (const [status, call] of [
        [201, (key) => create('made-second', { content: hashed }, key)],
        [200, (key) => save(setId, { content: hashed, display_name: 'Second' }, key)],
        [200, (key) => save(offId, { content: hashed, enabled: false }, key)],
        [200, (key) => remove(setId, key)],
      ] as Array<[number, (key: ReturnType<typeof newKey>) => Promise<Answer>]>) {
        const key = newKey();
        context().commits.before(moveFence);
        const answer = await changesNothing(() => call(key));
        expect(answer).toMatchObject({ status: 409, body: { error: 'conflict' } });
        // The refusal was for then: the same request is made when it comes again.
        const again = await call(key);
        expect(again.status, JSON.stringify(again.body)).toBe(status);
        if (status === 201) madeId = idOf(again);
      }
      for (const id of [madeId, offId]) expect((await remove(id)).status).toBe(200);
    }, 60_000);

    it.each([
      ['stays off', false, false],
      ['is switched off', true, false],
      ['is switched on', false, true],
    ])(
      'is read as it was until the save is committed (%s)',
      async (_name, before, after) => {
        const created = await create(`unconfirmed-${randomUUID()}`, {
          content: hashed,
          enabled: before,
        });
        const setId = idOf(created);
        const path = `${MAPPING}/sets/${setId}`;
        const was = await ok(path);
        let during: Json = {};
        let listed: Json | undefined;
        // All a request that ends here leaves is stored by now.
        context().commits.before(async () => {
          during = await ok(path);
          listed = ((await ok(`${MAPPING}/sets`)).sets as Json[]).find(({ id }) => id === setId);
        }, ofMapping);
        const saved = await save(setId, { content: salted, enabled: after });
        expect(saved.status, JSON.stringify(saved.body)).toBe(200);
        expect(during).toMatchObject({
          enabled: before,
          content_version: created.body.content_version,
          content: was.content,
        });
        expect(listed).toMatchObject({ content_version: created.body.content_version });
        const now = await ok(path);
        expect(now).toMatchObject({ enabled: after, content_version: saved.body.version_id });
        expect(saved.body.content_version).toBe(saved.body.version_id);
        expect(now.content).not.toEqual(was.content);
        expect((await remove(setId)).status).toBe(200);
      },
      60_000
    );

    it('has no content while its creation is not committed', async () => {
      let during: Json = {};
      context().commits.before(async () => {
        const { sets } = await ok(`${MAPPING}/sets`);
        const made = (sets as Json[]).find((set) => set.field_mapping_key === 'being-made');
        during = await ok(`${MAPPING}/sets/${String(made?.id)}`);
      }, ofMapping);
      const setId = idOf(await create('being-made', { content: hashed, enabled: false }));
      expect(during).toMatchObject({ id: setId, content_version: 'none', content: null });
      expect((await remove(setId)).status).toBe(200);
    });

    it('is refused a save the tenant could not sign in after, unless it cannot sign in already', async () => {
      const inUse = { confirm_impact: 1 };
      const refused = await changesNothing(() => save(hashedSet, { content: salted, ...inUse }));
      expect(refused).toMatchObject(STOPS_SIGN_IN);
      expect(refused.body).toMatchObject({ stage_failed: 'activate', version_discarded: true });
      // The same content in a set no sign-in reads.
      const setId = await spare('unread');
      expect((await save(setId, { content: salted })).status).toBe(200);
      expect((await remove(setId)).status).toBe(200);

      await whileFailing(async () => {
        const answer = await leaving(() => save(hashedSet, { content: salted, ...inUse }));
        expect(answer).toMatchObject({
          result: { status: 200 },
          moved: 1,
          records: [`identity_mapping.set.saved ${hashedSet} success`],
        });
      });
      // The tenant cannot sign in with it, so the way back is open.
      expect((await save(hashedSet, { content: hashed, ...inUse })).status).toBe(200);
      expect(
        await changesNothing(() => save(hashedSet, { content: salted, ...inUse }))
      ).toMatchObject(STOPS_SIGN_IN);
    }, 60_000);

    it('is not changed when it cannot be told what the save would do', async () => {
      const { core } = context();
      const row = await core.queryOne<{ identity_mapping: string }>(
        'SELECT identity_mapping FROM oauth_clients WHERE tenant_id = ? AND client_id = ?',
        [tenantId, clientId]
      );
      expect(row?.identity_mapping).toContain(hashedSet);
      // The key state the salts are read from cannot be decrypted.
      const state = await core.query<{ state_key: string; value_json: string }>(
        `SELECT state_key, value_json FROM core_coordination_state
          WHERE namespace = 'key_manager_state' AND scope_id = ?`,
        [tenantId]
      );
      expect(state).not.toEqual([]);
      const put = async (value: (stored: string) => string) => {
        for (const item of state)
          await core.execute(
            `UPDATE core_coordination_state SET value_json = ?
              WHERE namespace = 'key_manager_state' AND scope_id = ? AND state_key = ?`,
            [value(item.value_json), tenantId, item.state_key]
          );
      };
      const key = newKey();
      const again = () => save(hashedSet, { content: salted, confirm_impact: 1 }, key);
      await put(() => '{}');
      try {
        expect(await changesNothing(again)).toMatchObject({
          status: 400,
          body: { reason: 'aws_admin_change_guard_unavailable' },
        });
      } finally {
        await put((stored) => stored);
      }
      // The same request is judged when it comes again, now that it can be.
      expect(await changesNothing(again)).toMatchObject(STOPS_SIGN_IN);
    });

    it('lets one of two judged saves commit, over two connections', async () => {
      const second = context().second();
      try {
        const sets = [await spare('raced'), await spare('raced')];
        const before = await fence();
        // Each has been judged and is about to commit before either does.
        let release: () => void = () => undefined;
        const both = new Promise<void>((resolve) => (release = resolve));
        let waiting = 0;
        const meet = async () => {
          waiting += 1;
          if (waiting === 2) release();
          await both;
        };
        const answers = await Promise.all(
          [context(), second].map((target, index) => {
            target.commits.before(meet);
            return save(
              sets[index],
              { content: hashed, display_name: 'Raced' },
              newKey(),
              target.app
            );
          })
        );
        expect(waiting).toBe(2);
        expect(answers.map(({ status }) => status).sort()).toEqual([200, 409]);
        expect(await fence()).toBe(before + 1);
        const named = await context().admin.query<{ id: string }>(
          "SELECT id FROM field_mapping_sets WHERE tenant_id = ? AND display_name = 'Raced'",
          [tenantId]
        );
        expect(named).toEqual([{ id: sets[answers.findIndex(({ status }) => status === 200)] }]);
        for (const id of sets) expect((await remove(id)).status).toBe(200);
      } finally {
        await second.close();
      }
    }, 60_000);

    it('lets one of a save and a delete of the same set commit, over two connections', async () => {
      const second = context().second();
      try {
        const setId = await spare('contested');
        // The other connection deletes it once the save has been decided.
        let deleted: Answer | undefined;
        context().commits.before(async () => {
          deleted = await send(
            `${MAPPING}/sets/${setId}`,
            { method: 'DELETE', headers: newKey() },
            second.app
          );
        });
        const saved = await save(setId, { content: hashed });
        expect([deleted?.status, saved.status].sort()).toEqual([200, 409]);
        const left = await context().admin.query<{ id: string }>(
          'SELECT id FROM field_mapping_versions WHERE tenant_id = ? AND field_mapping_set_id = ?',
          [tenantId, setId]
        );
        expect(left.length > 0).toBe(saved.status === 200);
      } finally {
        await second.close();
      }
    }, 60_000);
  });

  describe('a set two administrators change at once', () => {
    it('moves its revision with every committed save, on or off', async () => {
      const setId = idOf(
        await create(`counted-${randomUUID()}`, { content: hashed, enabled: false })
      );
      expect(await revisionOf(setId)).toBe(1);
      for (const [index, body] of [
        { enabled: false },
        { enabled: false, display_name: 'Renamed' },
        {},
        { display_name: 'Again' },
        { enabled: false },
      ].entries()) {
        expect((await save(setId, { content: hashed, ...body })).status).toBe(200);
        expect(await revisionOf(setId), JSON.stringify(body)).toBe(index + 2);
      }
      expect((await remove(setId)).status).toBe(200);
    }, 60_000);

    it(
      'is not deleted by one who looked before a save that leaves it off was committed',
      async () =>
        withSecond(async (second) => {
          const setId = idOf(
            await create(`kept-off-${randomUUID()}`, { content: hashed, enabled: false })
          );
          const deletion = pausedDelete(second, setId);
          // The save's version is stored by now; the save itself is about to be committed.
          let started = false;
          context().commits.before(async () => {
            started = true;
            await deletion.looked;
          }, ofMapping);
          const saved = await save(setId, { content: hashed, enabled: false });
          deletion.proceed();
          expect(started).toBe(true);
          expect(saved.status, JSON.stringify(saved.body)).toBe(200);
          expect((await deletion.answer()).status).toBe(409);
          expect(await ok(`${MAPPING}/sets/${setId}`)).toMatchObject({
            content_version: saved.body.content_version,
          });
          expect((await remove(setId)).status).toBe(200);
        }),
      60_000
    );

    it.each([true, false])(
      'is left by the clean-up of its creation once another save of it is committed (on: %s)',
      async (enabled) =>
        withSecond(async (second) => {
          const key = `taken-over-${randomUUID()}`;
          let setId = '';
          let theirs: Answer | undefined;
          const failed = await withoutAudit(
            () => create(key, { content: hashed }),
            ofMapping,
            () =>
              // The creation is not made; the other save comes before what is left is removed.
              context().commits.before(async () => {
                const { admin } = context();
                const row = await admin.queryOne<{ id: string }>(
                  'SELECT id FROM field_mapping_sets WHERE tenant_id = ? AND field_mapping_key = ?',
                  [tenantId, key]
                );
                setId = row?.id ?? '';
                await admin.execute(
                  `DELETE FROM admin_coordination_state
                    WHERE scope_id = ? AND state_key = ?`,
                  [tenantId, `field_mapping:${setId}:activate`]
                );
                theirs = await save(setId, { content: hashed, enabled }, newKey(), second.app);
              }, deletesSet)
          );
          expect(failed.status).toBeGreaterThanOrEqual(500);
          expect(theirs?.status, JSON.stringify(theirs?.body)).toBe(200);
          expect(await ok(`${MAPPING}/sets/${setId}`)).toMatchObject({
            enabled,
            content_version: theirs?.body.content_version,
          });
          expect((await remove(setId)).status).toBe(200);
        }),
      60_000
    );

    it('is not taken out of use while a connection is being bound to it', async () => {
      const setId = await spare('held');
      const hold = (expiresAt: number) =>
        context().admin.execute(
          `INSERT INTO admin_coordination_state
             (scope_id, namespace, state_key, epoch_or_version, lease_owner, lease_expires_at,
              value_json, updated_at)
           VALUES (?, 'mapping_activation_lease', ?, 1, 'another', ?, '{}', 1)
           ON CONFLICT (scope_id, namespace, state_key)
             DO UPDATE SET lease_expires_at = excluded.lease_expires_at`,
          [tenantId, `field_mapping:${setId}:binding`, expiresAt]
        );
      await hold(Date.now() + 60_000);
      for (const call of [
        () => save(setId, { content: hashed }),
        () => save(setId, { content: hashed, enabled: false }),
        () => remove(setId),
      ])
        expect((await changesNothing(call)).status).toBe(409);
      // It ran out by itself.
      await hold(Date.now() - 1);
      expect((await save(setId, { content: hashed })).status).toBe(200);
      expect((await remove(setId)).status).toBe(200);
      await context().admin.execute(
        'DELETE FROM admin_coordination_state WHERE scope_id = ? AND state_key = ?',
        [tenantId, `field_mapping:${setId}:binding`]
      );
    }, 60_000);
  });

  describe('a set the platform owns', () => {
    const platform = (body: Json) =>
      send(`${MAPPING}/sets/${PLATFORM_SET}`, {
        method: 'PUT',
        tenantId: 'default',
        body: { display_name: 'Of the platform', confirm_impact: 1, ...body },
        headers: newKey(),
      });

    it('is saved with the fence, and hashes with the key of each tenant that signs in with it', async () => {
      const { admin, core, keys } = context();
      const { content } = await ok(`${MAPPING}/sets/${PLATFORM_SET}`);
      const released = async (owner: string) => {
        const { claims } = await applyOIDCIdentityMapping({
          adapter: core,
          env: {
            IDENTITY_MAPPING_READ_PORTS: createAwsIdentityMappingReadPorts({
              tenantId: owner,
              reader: admin,
            }),
            KEY_RUNTIME_PORTS: keys,
          } as unknown as Partial<Env>,
          tenantId: owner,
          clientId,
          subjectType: 'public',
          selector: { fieldMappingSetId: PLATFORM_SET },
          grantedScopes: ['openid', 'email'],
          claims: { sub: 'account', email: EMAIL },
        });
        return claims.email;
      };
      // Saved before anything names it: an activation of the platform's own is for every tenant.
      const saved = await leaving(() => platform({ content }));
      expect(saved.result.status, JSON.stringify(saved.result.body)).toBe(200);
      expect(saved.moved).toBe(1);
      // An app's own save may not name such a set; a sign-in that is to use it reads it all the same.
      await core.execute(
        'UPDATE oauth_clients SET identity_mapping = ? WHERE tenant_id = ? AND client_id = ?',
        [JSON.stringify({ fieldMappingSetId: PLATFORM_SET }), tenantId, clientId]
      );
      try {
        const values = [await released(tenantId), await released('default')];
        for (const value of values) expect(value).toMatch(/^[0-9a-f]{64}$/u);
        expect(values[0]).not.toBe(values[1]);
        // Used by a sign-in of another tenant than the administrator's: neither switched off
        // nor deleted.
        for (const call of [
          () => platform({ content, enabled: false }),
          () =>
            send(`${MAPPING}/sets/${PLATFORM_SET}`, {
              method: 'DELETE',
              tenantId: 'default',
              headers: newKey(),
            }),
        ])
          expect((await changesNothing(call)).status).toBe(409);
      } finally {
        await bind({ fieldMappingSetId: hashedSet });
      }
    }, 60_000);
  });

  describe('the test users', () => {
    const put = (label: string, app?: SettingsPagesContext['app']) =>
      send(
        `${MAPPING}/test-users`,
        { method: 'PUT', body: { test_users: [{ label, attributes: { email: EMAIL } }] } },
        app
      );
    const labels = async () =>
      ((await ok(`${MAPPING}/test-users`)).test_users as Json[]).map(({ label }) => label);

    it('are replaced with their record in one commit, and without the fence', async () => {
      expect(await leaving(() => put('First'))).toMatchObject({
        result: { status: 200 },
        moved: 0,
        records: [`identity_mapping.test_users.replaced ${tenantId} success`],
      });
      const answer = await changesNothing(() => withoutAudit(() => put('Second'), ofMapping));
      expect(answer.status).toBeGreaterThanOrEqual(500);
      expect(await labels()).toEqual(['First']);
      expect((await put('Second')).status).toBe(200);
      expect(await labels()).toEqual(['Second']);
    });

    it.each(['no list', 'a list'])(
      'are replaced by one of two saves at once, from %s',
      async (from) =>
        withSecond(async (second) => {
          if (from === 'no list') {
            await context().admin.execute(
              'DELETE FROM identity_mapping_reviews WHERE tenant_id = ?',
              [tenantId]
            );
            await context().admin.execute(
              `DELETE FROM admin_coordination_state
              WHERE scope_id = ? AND state_key = 'identity_mapping_test_users'`,
              [tenantId]
            );
          }
          let other: Answer | undefined;
          context().commits.before(async () => {
            other = await put('Other', second.app);
          }, ofMapping);
          const answer = await leaving(() => put('Mine'));
          expect(other?.status).toBe(200);
          expect(answer).toMatchObject({
            result: { status: 409, body: { error: 'conflict' } },
            records: [`identity_mapping.test_users.replaced ${tenantId} success`],
          });
          expect(await labels()).toEqual(['Other']);
        })
    );
  });

  describe('the incoming mapping of a connection', () => {
    const KINDS = [
      ['op', 'provider_quirks', { namespace: 'oidc.userinfo', path: 'email' }],
      ['idp', 'config_json', { namespace: 'saml.attribute', path: 'mail' }],
    ] as const;
    const pathOf = (kind: string) => `${MAPPING}/inbound/${kind}/${kind}-${tenantId}`;
    const settingsOf = async (kind: string, column: string) => {
      const row = await context().core.queryOne<{ settings: string | null }>(
        `SELECT ${column} AS settings FROM external_identity_providers
          WHERE tenant_id = ? AND id = ?`,
        [tenantId, `${kind}-${tenantId}`]
      );
      return JSON.parse(row?.settings ?? '{}') as Record<string, Json | undefined>;
    };
    const boundTo = async (kind: string, column: string) => {
      const settings = await settingsOf(kind, column);
      const binding = kind === 'op' ? settings.inboundIdentityMapping : settings.identityMapping;
      return binding?.fieldMappingSetId as string | undefined;
    };
    async function draft(kind: string, source: Json) {
      const { revision, targets } = await ok(pathOf(kind));
      const target = (targets as Json[]).find((item) => item.path === 'name') as Json;
      const targetRef = { side: 'destination', namespace: target.namespace, path: target.path };
      return {
        revision,
        sources: [{ ...source, cardinality: 'single' }],
        rules: [
          {
            ruleKey: 'hash',
            ruleKind: 'transform',
            action: 'allow',
            targetRef,
            output: { stepIndex: 0 },
            edges: [{ sourceRef: { side: 'source', ...source }, targetRef }],
            transforms: [
              { operation: 'hash', parameters: { encoding: 'hex' }, inputs: [{ edgeIndex: 0 }] },
            ],
          },
        ],
      };
    }
    const put = (kind: string, body: Json, headers = newKey()) =>
      send(pathOf(kind), { method: 'PUT', body, headers });
    const activeSets = async () =>
      (
        await context().admin.query<{ id: string }>(
          `SELECT id FROM field_mapping_sets
            WHERE tenant_id = ? AND field_mapping_key LIKE 'inbound.%' ORDER BY id`,
          [tenantId]
        )
      ).map(({ id }) => id);

    beforeAll(async () => {
      const entityId = `https://${tenantId}.idp.example.test`;
      for (const [kind, type, config] of [
        ['op', 'oidc', {}],
        ['idp', 'saml_idp', { entityId }],
      ] as const)
        await context().core.execute(
          `INSERT INTO external_identity_providers
             (id, tenant_id, name, protocol, provider_type, entity_id, config_json, created_at,
              updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1, 1)`,
          [
            `${kind}-${tenantId}`,
            tenantId,
            `Provider ${kind}`,
            type,
            type,
            kind === 'op' ? null : entityId,
            JSON.stringify(config),
          ]
        );
    });

    it('is asked a second passkey check first, and writes nothing until it is made', async () => {
      const body = await draft('op', KINDS[0][2]);
      const refused = await changesNothing(() => put('op', body));
      expect(refused).toMatchObject({ status: 403, body: { error: 'step_up_required' } });
      // The check itself is another test's subject.
      const store = new DatabaseSettingsCanonicalStore(context().admin);
      const scope = { type: 'platform' } as const;
      const stored = await store.load('security', scope);
      const data = { ...stored?.data, 'security.admin_step_up_enforced': false };
      const next = { data, version: generateVersion(data) };
      if (stored) await store.compareAndSet('security', scope, stored.version, next);
      else await store.create('security', scope, next);
    });

    it.each(KINDS)(
      'is put in use and bound to the %s with a record of each',
      async (kind, column, source) => {
        const body = await draft(kind, source);
        const key = newKey();
        const saved = await leaving(() => put(kind, body, key));
        expect(saved.result.status, JSON.stringify(saved.result.body)).toBe(200);
        expect(saved.result.body).toMatchObject({ configured: true, editable: true });
        const setId = await boundTo(kind, column);
        expect(saved).toMatchObject({
          moved: 1,
          records: [
            `identity_mapping.inbound.saved ${kind}-${tenantId} success`,
            `identity_mapping.inbound.saved.requested ${kind}-${tenantId} success`,
            `identity_mapping.set.saved ${setId} success`,
          ],
        });
        expect(await activeSets()).toContain(setId);
        expect(await ok(pathOf(kind))).toMatchObject({ configured: true });
        // What else the provider's settings hold is kept.
        if (kind === 'idp')
          expect(await settingsOf(kind, column)).toMatchObject({
            entityId: `https://${tenantId}.idp.example.test`,
          });
        expect(await leaving(() => put(kind, body, key))).toMatchObject({
          result: { status: 200, body: saved.result.body },
          moved: 0,
          records: [],
        });
        // Decided on a connection that has changed since.
        expect((await changesNothing(() => put(kind, body))).status).toBe(409);
      },
      60_000
    );

    /** The batch of the intent, between the activation and the change of the provider. */
    const ofIntent = (statements: PreparedStatement[]) =>
      audited(statements) && !ofMapping(statements);
    const newest = async () => {
      const row = await context().admin.queryOne<{ id: string }>(
        `SELECT id FROM field_mapping_sets
          WHERE tenant_id = ? AND field_mapping_key LIKE 'inbound.%'
          ORDER BY created_at DESC, updated_at DESC LIMIT 1`,
        [tenantId]
      );
      return row?.id ?? '';
    };
    const holds = async () =>
      (
        await context().admin.query<{ state_key: string }>(
          `SELECT state_key FROM admin_coordination_state
            WHERE scope_id = ? AND state_key LIKE 'field_mapping:%:binding'`,
          [tenantId]
        )
      ).map(({ state_key }) => state_key);

    it.each(KINDS)(
      'cannot be deleted before the %s is bound to it, nor by one who looked before then',
      async (kind, column, source) =>
        withSecond(async (second) => {
          const body = await draft(kind, source);
          let setId = '';
          let early: Answer | undefined;
          let held: string[] = [];
          let deletion: ReturnType<typeof pausedDelete> | undefined;
          context().commits.before(async () => {
            setId = await newest();
            held = await holds();
            early = await removeOver(second, setId);
            deletion = pausedDelete(second, setId);
            await deletion.looked;
          }, ofIntent);
          const saved = await put(kind, body);
          deletion?.proceed();
          expect(saved.status, JSON.stringify(saved.body)).toBe(200);
          expect(held).toEqual([`field_mapping:${setId}:binding`]);
          expect(early?.status).toBe(409);
          expect((await deletion?.answer())?.status).toBe(409);
          expect(await boundTo(kind, column)).toBe(setId);
          expect(await activeSets()).toContain(setId);
          expect(await holds()).toEqual([]);
          // What names it from now on is the provider.
          expect((await changesNothing(() => remove(setId))).status).toBe(409);
        }),
      60_000
    );

    it('is saved by the same request when a change that got in its way is over', async () => {
      const [kind, column, source] = KINDS[0];
      const body = await draft(kind, source);
      const before = await boundTo(kind, column);
      const key = newKey();
      context().commits.before(moveFence);
      expect((await changesNothing(() => put(kind, body, key))).status).toBe(409);
      const again = await put(kind, body, key);
      expect(again.status, JSON.stringify(again.body)).toBe(200);
      expect(await boundTo(kind, column)).not.toBe(before);
    }, 60_000);

    it('is left by the clean-up of a failed save once another save of it is committed', async () => {
      const [kind, , source] = KINDS[0];
      const body = await draft(kind, source);
      let setId = '';
      const failed = await withoutAudit(
        () => put(kind, body),
        ofIntent,
        async () => {
          setId = await newest();
          await context().admin.execute(
            `UPDATE field_mapping_sets SET revision = revision + 1, display_name = 'Theirs'
              WHERE tenant_id = ? AND id = ?`,
            [tenantId, setId]
          );
        }
      );
      expect(failed.status).toBeGreaterThanOrEqual(500);
      expect(await activeSets()).toContain(setId);
    }, 60_000);

    it.each(KINDS)(
      'leaves the %s bound as it was wherever a save fails',
      async (kind, column, source) => {
        const { core, commits } = context();
        const before = await boundTo(kind, column);
        const sets = await activeSets();
        const heldBefore = await holds();
        const unchanged = async () => {
          expect(await boundTo(kind, column)).toBe(before);
          expect(await activeSets()).toEqual(sets);
          expect(await holds()).toEqual(heldBefore);
        };
        const attempt = async () => put(kind, await draft(kind, source));

        // The record of the activation cannot be written.
        const unrecorded = await changesNothing(() => withoutAudit(attempt, ofMapping));
        expect(unrecorded.status).toBeGreaterThanOrEqual(500);
        await unchanged();
        // The fence moved.
        commits.before(moveFence);
        expect((await changesNothing(attempt)).status).toBe(409);
        await unchanged();
        // The intent of the provider's change cannot be written: the mapping is taken back.
        const noIntent = await leaving(() =>
          withoutAudit(attempt, (statements) => !ofMapping(statements))
        );
        expect(noIntent.result.status).toBeGreaterThanOrEqual(500);
        expect(noIntent.records.map((record) => record.split(' ')[0])).toEqual([
          'identity_mapping.set.deleted',
          'identity_mapping.set.saved',
        ]);
        await unchanged();
        // The provider changed after it was read: the same.
        const body = await draft(kind, source);
        commits.before(async () => {
          await core.execute(
            `UPDATE external_identity_providers SET updated_at = updated_at + 1
              WHERE tenant_id = ? AND id = ?`,
            [tenantId, `${kind}-${tenantId}`]
          );
        });
        const changed = await leaving(() => put(kind, body));
        expect(changed.result).toMatchObject({ status: 409 });
        expect(changed.records.map((record) => record.split(' ')[0])).toEqual(
          expect.arrayContaining(['identity_mapping.set.deleted', 'identity_mapping.set.saved'])
        );
        await unchanged();
      },
      60_000
    );
  });
}
