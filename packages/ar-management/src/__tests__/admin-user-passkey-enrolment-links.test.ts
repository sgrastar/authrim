/**
 * The passkey enrolment link routes over a real migrated Core database: the link row, the
 * administrator's audit (intent, outcome, Core marker), and the rule that the link is stored,
 * logged and audited nowhere. The step-up gate, the account lookup and the audit stores are
 * replaced; the link service and the audit protocol are the real ones.
 */
import { createMemoryAccountLifecycleAuditStore } from '@authrim/ar-lib-core';
import { readFileSync } from 'node:fs';
import { Hono } from 'hono';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DatabaseAdapter, Env } from '@authrim/ar-lib-core';
import {
  ACCOUNT_ID,
  METADATA_JSON,
  TENANT,
  USER,
  completedMarkers,
  everyStoredText,
  linkRow,
  openCore,
  seedAccount,
  seedPasskey,
  type CoreFixture,
} from './helpers/passkey-enrolment-link-fixture';

const state = vi.hoisted(() => ({
  core: null as DatabaseAdapter | null,
  store: null as unknown as ReturnType<
    typeof import('@authrim/ar-lib-core').createMemoryAccountLifecycleAuditStore
  >,
  stepUp: vi.fn<(descriptor: Record<string, unknown>) => Response | null>(() => null),
  history: vi.fn<(input: Record<string, unknown>) => void>(),
}));

vi.mock('../admin-account-storage', () => ({
  adminAccountCoreAdapter: async (_c: unknown, _tenant: string, userId: string) =>
    userId === 'no-route' ? null : state.core,
}));
vi.mock('../account-lifecycle-audit', async () => {
  const { systemLifecycleAuditActor } = await import('@authrim/ar-lib-core');
  return {
    accountLifecycleAuditFromContext: async (
      _c: unknown,
      action: string,
      metadata?: Record<string, unknown>
    ) => ({
      store: state.store,
      action,
      actor: systemLifecycleAuditActor('test'),
      ...(metadata ? { metadata } : {}),
    }),
  };
});
vi.mock('../admin-step-up-gate', () => ({
  requireAdminStepUp: async (_c: unknown, descriptor: Record<string, unknown>) =>
    state.stepUp(descriptor),
  refuseAdminFreshAuth: vi.fn(),
}));
vi.mock('../admin-operation-audit', () => ({
  recordAdminOperationAudit: async (_c: unknown, input: Record<string, unknown>) => {
    state.history(input);
    return 'audit-1';
  },
}));
vi.mock('../admin-shared', async (original) => ({
  ...(await original<typeof import('../admin-shared')>()),
  logSanitizedError: vi.fn(),
}));

import {
  adminUserPasskeyEnrolmentLinkGetHandler,
  adminUserPasskeyEnrolmentLinkIssueHandler,
  adminUserPasskeyEnrolmentLinkRevokeHandler,
} from '../admin-user-passkey-enrolment-links';

const LOGIN = 'https://login.example.test';
const LINKS = '/users/user-1/passkey-enrolment-links';

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

describe('passkey enrolment link routes (real SQL)', () => {
  let core: CoreFixture;
  let env: Record<string, unknown>;
  let app: Hono<{ Bindings: Env }>;
  let logged: string[];

  async function call(path: string, method: string, body?: unknown, rawBody?: string) {
    return app.request(
      path,
      {
        method,
        headers: { 'Content-Type': 'application/json' },
        ...(rawBody !== undefined
          ? { body: rawBody }
          : body === undefined
            ? {}
            : { body: JSON.stringify(body) }),
      },
      env
    );
  }
  const issue = (body?: unknown, user = 'user-1') =>
    call(`/users/${user}/passkey-enrolment-links`, 'POST', body);
  const tokenOf = (url: string) => new URL(url).hash.match(/t=([A-Za-z0-9_-]{43})$/u)![1];
  const outcomes = () =>
    [...state.store.records.values()].filter((row) => !row.action.endsWith('.requested'));
  const intents = () =>
    [...state.store.records.values()].filter((row) => row.action.endsWith('.requested'));

  beforeEach(() => {
    core = openCore();
    seedAccount(core.db);
    state.core = core.adapter;
    state.store = createMemoryAccountLifecycleAuditStore();
    state.stepUp.mockReset().mockReturnValue(null);
    state.history.mockReset();
    logged = [];
    for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
      vi.spyOn(console, level).mockImplementation((...args: unknown[]) => {
        logged.push(args.map(String).join(' '));
      });
    // Single-tenant, with the login UI on its own host: the tenant's login page is UI_URL.
    env = {
      UI_URL: `${LOGIN}/`,
      ISSUER_URL: 'https://auth.example.test',
      LOGIN_UI_EXECUTION_HOST_MODE: 'dedicated',
      AUTHRIM_ENVIRONMENT_NAME: 'env-a',
    };
    app = new Hono<{ Bindings: Env }>();
    app.use('*', async (c, next) => {
      c.set('tenantId' as never, TENANT as never);
      c.set(
        'adminAuth' as never,
        { userId: 'admin-1', actorType: 'human', authMethod: 'session' } as never
      );
      await next();
    });
    app.post('/users/:id/passkey-enrolment-links', adminUserPasskeyEnrolmentLinkIssueHandler);
    app.get('/users/:id/passkey-enrolment-links/current', adminUserPasskeyEnrolmentLinkGetHandler);
    app.delete(
      '/users/:id/passkey-enrolment-links/current',
      adminUserPasskeyEnrolmentLinkRevokeHandler
    );
  });
  afterEach(() => {
    core.db.close();
    vi.restoreAllMocks();
  });

  describe('issuing', () => {
    it('answers 201 with the link and stores, logs and audits it nowhere', async () => {
      const response = await issue({});
      expect(response.status).toBe(201);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      const body = await response.json<{ url: string; expiresAt: string }>();
      expect(Object.keys(body).sort()).toEqual(['expiresAt', 'url']);
      expect(body.url).toMatch(
        /^https:\/\/login\.example\.test\/enroll\/passkey#u=user-1&t=[A-Za-z0-9_-]{43}$/u
      );
      const token = tokenOf(body.url);

      const row = linkRow(core.db)!;
      expect(row).toMatchObject({ status: 'issued', epoch_or_version: 1 });
      expect(new Date(body.expiresAt).getTime()).toBe(row.expires_at);
      const value = JSON.parse(row.value_json) as Record<string, unknown>;
      expect(value).toMatchObject({
        tokenSha256: await sha256Hex(token),
        issuedBy: 'admin-1',
        issuerEnvironmentId: 'env-a',
        allowAdditional: false,
        loginOrigin: LOGIN,
        rpId: 'login.example.test',
        accountId: ACCOUNT_ID,
      });
      expect(value).not.toHaveProperty('reasonHash');

      // The token, the URL and the user-visible fragment appear in no table, audit record,
      // history entry or log line.
      const everything = [
        everyStoredText(core.db),
        JSON.stringify([...state.store.records.values()]),
        JSON.stringify(state.history.mock.calls),
        logged.join('\n'),
      ].join('\n');
      expect(everything).not.toContain(token);
      expect(everything).not.toContain('/enroll/passkey');
      // Only the Core marker is in the idempotency table, never a response body.
      const rows = core.db.prepare('SELECT method FROM idempotency_records').all() as Array<{
        method: string;
      }>;
      expect(rows.map((r) => r.method)).toEqual(['INTERNAL_ACCOUNT_LIFECYCLE_WRITE']);
      expect(completedMarkers(core.db)).toBe(1);
    });

    it('records the intent and the outcome with the link facts, and the user history entry', async () => {
      const response = await issue({});
      const token = tokenOf((await response.json<{ url: string }>()).url);
      const row = linkRow(core.db)!;

      expect(intents()).toHaveLength(1);
      expect(outcomes()).toHaveLength(1);
      const outcome = outcomes()[0];
      expect(outcome).toMatchObject({
        action: 'user.passkey_enrolment.issued',
        result: 'success',
        resource_type: 'user',
        resource_id: USER,
      });
      expect(outcome.metadata).toMatchObject({
        linkVersion: 1,
        expiresAt: new Date(row.expires_at!).toISOString(),
        allowAdditional: false,
        tokenHashPrefix: (await sha256Hex(token)).slice(0, 8),
      });
      expect(outcome.metadata).not.toHaveProperty('reason');
      expect(Object.keys(outcome.metadata as object)).not.toContain('tokenSha256');

      expect(state.history).toHaveBeenCalledTimes(1);
      expect(state.history.mock.calls[0][0]).toMatchObject({
        adminRecordCoCommitted: true,
        action: 'user.passkey_enrolment.issued',
        resourceType: 'user',
        resourceId: USER,
        endUser: { userId: USER },
      });
    });

    it('asks the step-up once, after validation, bound to the link version and the account metadata', async () => {
      await issue({});
      expect(state.stepUp).toHaveBeenCalledTimes(1);
      expect(state.stepUp.mock.calls[0][0]).toEqual({
        operation: 'user.passkey_enrolment.issue',
        targetTenantId: TENANT,
        targetIds: [USER],
        params: { allowAdditional: false, reason: null },
        resourceVersion: `0:${await sha256Hex(METADATA_JSON)}`,
      });
      // A second issue is bound to the version the first one wrote.
      await issue({});
      expect(state.stepUp.mock.calls[1][0]).toMatchObject({
        resourceVersion: `1:${await sha256Hex(METADATA_JSON)}`,
      });
    });

    it('replaces the earlier link on a second issue', async () => {
      const first = tokenOf((await (await issue({})).json<{ url: string }>()).url);
      const second = tokenOf((await (await issue({})).json<{ url: string }>()).url);
      expect(first).not.toBe(second);
      const row = linkRow(core.db)!;
      expect(row.epoch_or_version).toBe(2);
      expect((JSON.parse(row.value_json) as { tokenSha256: string }).tokenSha256).toBe(
        await sha256Hex(second)
      );
      expect(completedMarkers(core.db)).toBe(2);
    });

    it('accepts an empty body', async () => {
      expect((await call(LINKS, 'POST', undefined, '')).status).toBe(201);
    });

    it('adds a passkey for a user who has one when asked, with a normalised reason kept in audit only', async () => {
      seedPasskey(core.db);
      const response = await issue({ allowAdditional: true, reason: '  Café lost phone  ' });
      expect(response.status).toBe(201);
      const reason = 'Café lost phone';
      const digest = await sha256Hex(reason);

      expect(state.stepUp.mock.calls[0][0]).toMatchObject({
        operation: 'user.passkey_enrolment.issue_additional',
        alsoCovers: ['user.passkey_enrolment.issue'],
        params: { allowAdditional: true, reason: digest },
      });
      const value = JSON.parse(linkRow(core.db)!.value_json) as Record<string, unknown>;
      expect(value).toMatchObject({ allowAdditional: true, reasonHash: digest });
      // The reason text is in the audit records only: not in Core, not in the user's history.
      expect(everyStoredText(core.db)).not.toContain('lost phone');
      expect(JSON.stringify(state.history.mock.calls)).not.toContain('lost phone');
      expect(intents()[0].metadata).toMatchObject({ allowAdditional: true, reason });
      expect(outcomes()[0].metadata).toMatchObject({ allowAdditional: true, reason });
    });

    it('refuses a user who has a passkey, leaving no marker, and settles the intent as not applied', async () => {
      seedPasskey(core.db);
      const response = await issue({});
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'user_already_has_passkey' });
      expect(linkRow(core.db)).toBeUndefined();
      expect(completedMarkers(core.db)).toBe(0);
      expect(intents()).toHaveLength(1);
      expect(outcomes()).toHaveLength(1);
      expect(outcomes()[0]).toMatchObject({
        action: 'user.passkey_enrolment.issued',
        result: 'failure',
      });
      expect(outcomes()[0].metadata).toMatchObject({ reason: 'not_applied' });
      expect(state.history).not.toHaveBeenCalled();
    });

    it('refuses an account that is not active', async () => {
      core.db.prepare("UPDATE identity_accounts SET lifecycle_state = 'suspended'").run();
      const response = await issue({});
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'account_not_active' });
      expect(linkRow(core.db)).toBeUndefined();
      expect(completedMarkers(core.db)).toBe(0);
    });

    it('answers 404 for a user that does not exist, without asking the step-up', async () => {
      for (const user of ['nobody', 'no-route']) {
        const response = await issue({}, user);
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: 'not_found' });
      }
      expect(state.stepUp).not.toHaveBeenCalled();
      expect(state.store.records.size).toBe(0);
    });

    it('refuses without writing when the step-up refuses', async () => {
      state.stepUp.mockReturnValue(Response.json({ error: 'step_up_required' }, { status: 403 }));
      const response = await issue({});
      expect(response.status).toBe(403);
      expect(linkRow(core.db)).toBeUndefined();
      expect(state.store.records.size).toBe(0);
      expect(completedMarkers(core.db)).toBe(0);
    });

    it('refuses with 503 and makes no change when the intent cannot be recorded', async () => {
      state.store.failCommits(true);
      const response = await issue({});
      expect(response.status).toBe(503);
      expect(await response.json()).toMatchObject({ error: 'account_lifecycle_audit_unavailable' });
      expect(linkRow(core.db)).toBeUndefined();
      expect(completedMarkers(core.db)).toBe(0);
    });

    it('answers 503 login_ui_unavailable when the login address is missing or not a URL', async () => {
      const configured = env;
      for (const ui of [undefined, '', 'not a url', 'ftp://login.example.test']) {
        // Without an issuer URL nothing else can name the login page.
        env = { ...configured, UI_URL: ui, ISSUER_URL: undefined };
        const response = await issue({});
        expect(response.status).toBe(503);
        expect(await response.json()).toMatchObject({ error: 'login_ui_unavailable' });
      }
      expect(linkRow(core.db)).toBeUndefined();
      expect(state.stepUp).not.toHaveBeenCalled();
    });

    describe("the tenant's login origin", () => {
      const urlOf = async () => (await (await issue({})).json<{ url: string }>()).url;
      const storedLogin = () => {
        const value = JSON.parse(linkRow(core.db)!.value_json) as Record<string, unknown>;
        return { loginOrigin: value.loginOrigin, rpId: value.rpId };
      };

      it('builds the link on a UI base URL the tenant set', async () => {
        const tenantLogin = 'https://signin.tenant-a.example';
        env = {
          ...env,
          BASE_DOMAIN: 'auth.example.test',
          ALLOWED_ORIGINS: `${LOGIN},${tenantLogin}`,
          SETTINGS: {
            get: async (key: string) =>
              key === `settings:tenant:${TENANT}:tenant`
                ? JSON.stringify({ 'tenant.ui_base_url': tenantLogin })
                : null,
          },
        };
        expect(await urlOf()).toMatch(/^https:\/\/signin\.tenant-a\.example\/enroll\/passkey#/u);
        expect(storedLogin()).toEqual({
          loginOrigin: tenantLogin,
          rpId: 'signin.tenant-a.example',
        });
      });

      it("builds the link on the tenant's own host in a multi-tenant deployment", async () => {
        env = { ...env, BASE_DOMAIN: 'auth.example.test' };
        expect(await urlOf()).toMatch(
          /^https:\/\/tenant-a\.auth\.example\.test\/enroll\/passkey#/u
        );
        expect(storedLogin()).toEqual({
          loginOrigin: 'https://tenant-a.auth.example.test',
          rpId: 'tenant-a.auth.example.test',
        });
      });

      it('builds the link on UI_URL in a single-tenant deployment with a dedicated login host', async () => {
        expect(await urlOf()).toMatch(/^https:\/\/login\.example\.test\/enroll\/passkey#/u);
        expect(storedLogin()).toEqual({ loginOrigin: LOGIN, rpId: 'login.example.test' });
      });
    });

    describe('validation', () => {
      it.each([
        ['an unknown key', { reason: 'x', extra: 1 }, 'invalid_request'],
        ['a non-boolean allowAdditional', { allowAdditional: 'yes' }, 'invalid_request'],
        ['a non-string reason', { reason: 5 }, 'invalid_request'],
        ['an empty reason', { reason: '   ' }, 'invalid_request'],
        ['a reason over 500 characters', { reason: 'a'.repeat(501) }, 'invalid_request'],
        ['allowAdditional without a reason', { allowAdditional: true }, 'reason_required'],
        [
          'allowAdditional with a blank reason',
          { allowAdditional: true, reason: '  ' },
          'reason_required',
        ],
        ['an array body', [], 'invalid_request'],
        ['a null body', null, 'invalid_request'],
      ])('refuses %s', async (_label, body, error) => {
        const response = await call(LINKS, 'POST', undefined, JSON.stringify(body));
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ error });
        expect(state.stepUp).not.toHaveBeenCalled();
        expect(state.store.records.size).toBe(0);
        expect(linkRow(core.db)).toBeUndefined();
      });

      it('refuses a body that is not JSON', async () => {
        const response = await call(LINKS, 'POST', undefined, '{nope');
        expect(response.status).toBe(400);
      });

      it('takes a reason of exactly 500 characters, counted as characters', async () => {
        expect((await issue({ reason: 'あ'.repeat(500) })).status).toBe(201);
        expect((await issue({ reason: '😀'.repeat(501) })).status).toBe(400);
      });
    });
  });

  describe('reading the current link', () => {
    it('answers the state without the token, its hash or the URL', async () => {
      const issued = await (await issue({})).json<{ url: string }>();
      const token = tokenOf(issued.url);
      const response = await call(`${LINKS}/current`, 'GET');
      expect(response.status).toBe(200);
      expect(response.headers.get('Cache-Control')).toBe('no-store');
      const text = await response.text();
      const body = JSON.parse(text) as Record<string, unknown>;
      const row = linkRow(core.db)!;
      expect(body).toEqual({
        status: 'issued',
        issuedAt: expect.any(String) as string,
        expiresAt: new Date(row.expires_at!).toISOString(),
        issuedBy: 'admin-1',
        allowAdditional: false,
      });
      expect(text).not.toContain(token);
      expect(text).not.toContain(await sha256Hex(token));
      expect(text).not.toContain('enroll');
    });

    it('maps an issued link past its expiry to expired, and reports consumed and revoked', async () => {
      await issue({});
      const set = (sql: string) => core.db.prepare(sql).run();
      const status = async () =>
        (await (await call(`${LINKS}/current`, 'GET')).json<{ status: string }>()).status;

      set('UPDATE core_coordination_state SET expires_at = 1000');
      expect(await status()).toBe('expired');
      set("UPDATE core_coordination_state SET status = 'consumed'");
      expect(await status()).toBe('consumed');
      set("UPDATE core_coordination_state SET status = 'revoked'");
      expect(await status()).toBe('revoked');
    });

    it('reports an issued link as revoked once the account moved through a lifecycle transition', async () => {
      await issue({});
      const status = async () =>
        (await (await call(`${LINKS}/current`, 'GET')).json<{ status: string }>()).status;
      const transition = (state: string, version: number) =>
        core.db
          .prepare('UPDATE identity_accounts SET lifecycle_state = ?, metadata_json = ?')
          .run(state, JSON.stringify({ status: state, lifecycle_version: version }));
      // A write that leaves the metadata alone keeps the link.
      core.db.prepare('UPDATE identity_accounts SET last_login_at = 5').run();
      expect(await status()).toBe('issued');
      transition('suspended', 2);
      transition('active', 3);
      expect(await status()).toBe('revoked');
      // Expiry is told first, as the end-user API tells it.
      core.db.prepare('UPDATE core_coordination_state SET expires_at = 1000').run();
      expect(await status()).toBe('expired');
      // A link issued after the transition is usable again.
      expect((await issue({})).status).toBe(201);
      expect(await status()).toBe('issued');
    });

    it('answers 404 for a user without a link and for a user that does not exist', async () => {
      for (const user of ['user-1', 'nobody', 'no-route']) {
        const response = await call(`/users/${user}/passkey-enrolment-links/current`, 'GET');
        expect(response.status).toBe(404);
        expect(await response.json()).toMatchObject({ error: 'not_found' });
      }
    });

    it('answers 404 for a stored link it cannot read', async () => {
      await issue({});
      core.db.prepare("UPDATE core_coordination_state SET value_json = '{}'").run();
      expect((await call(`${LINKS}/current`, 'GET')).status).toBe(404);
    });
  });

  describe('revoking', () => {
    it('revokes an issued link, with the marker, the audit and the step-up', async () => {
      await issue({});
      state.stepUp.mockClear();
      const response = await call(`${LINKS}/current`, 'DELETE');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'revoked' });
      expect(response.headers.get('Cache-Control')).toBe('no-store');

      expect(linkRow(core.db)).toMatchObject({ status: 'revoked', epoch_or_version: 2 });
      expect(state.stepUp).toHaveBeenCalledTimes(1);
      expect(state.stepUp.mock.calls[0][0]).toEqual({
        operation: 'user.passkey_enrolment.revoke',
        targetTenantId: TENANT,
        targetIds: [USER],
        resourceVersion: '1',
      });
      expect(completedMarkers(core.db)).toBe(2);
      const revoked = outcomes().find((row) => row.action === 'user.passkey_enrolment.revoked')!;
      expect(revoked).toMatchObject({ result: 'success', resource_id: USER });
      expect(revoked.metadata).toMatchObject({ linkVersion: 2 });
      expect(state.history.mock.calls.at(-1)![0]).toMatchObject({
        adminRecordCoCommitted: true,
        action: 'user.passkey_enrolment.revoked',
        endUser: { userId: USER },
      });
    });

    it('answers 200 again for a link that is already revoked, without a new audit run', async () => {
      await issue({});
      await call(`${LINKS}/current`, 'DELETE');
      const before = state.store.records.size;
      state.stepUp.mockClear();
      const response = await call(`${LINKS}/current`, 'DELETE');
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ status: 'revoked' });
      expect(state.store.records.size).toBe(before);
      expect(state.stepUp).not.toHaveBeenCalled();
    });

    it('refuses a link that was already used', async () => {
      await issue({});
      core.db.prepare("UPDATE core_coordination_state SET status = 'consumed'").run();
      const response = await call(`${LINKS}/current`, 'DELETE');
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'enrolment_link_used' });
      expect(linkRow(core.db)!.status).toBe('consumed');
    });

    it('answers 404 without a link or a user', async () => {
      for (const user of ['user-1', 'nobody', 'no-route']) {
        const response = await call(`/users/${user}/passkey-enrolment-links/current`, 'DELETE');
        expect(response.status).toBe(404);
      }
      expect(state.stepUp).not.toHaveBeenCalled();
    });

    it('refuses without writing when the step-up refuses', async () => {
      await issue({});
      const records = state.store.records.size;
      state.stepUp.mockReturnValue(Response.json({ error: 'step_up_required' }, { status: 403 }));
      expect((await call(`${LINKS}/current`, 'DELETE')).status).toBe(403);
      expect(linkRow(core.db)!.status).toBe('issued');
      expect(state.store.records.size).toBe(records);
    });

    it('settles the intent as not applied when the link changed after it was read', async () => {
      await issue({});
      // The step-up runs between the read and the write: the link moves there.
      state.stepUp.mockImplementation(() => {
        core.db
          .prepare(
            "UPDATE core_coordination_state SET epoch_or_version = epoch_or_version + 1, status = 'issued'"
          )
          .run();
        return null;
      });
      const response = await call(`${LINKS}/current`, 'DELETE');
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: 'account_busy' });
      expect(linkRow(core.db)!.status).toBe('issued');
      // The first issue's marker only: the refused revoke left none.
      expect(completedMarkers(core.db)).toBe(1);
    });

    it('refuses with 503 and no change when the intent cannot be recorded', async () => {
      await issue({});
      state.store.failCommits(true);
      const response = await call(`${LINKS}/current`, 'DELETE');
      expect(response.status).toBe(503);
      expect(linkRow(core.db)!.status).toBe('issued');
    });
  });

  it('does not put the issuing route behind the idempotency middleware (it stores response bodies)', () => {
    const index = readFileSync(new URL('../index.ts', import.meta.url), 'utf8');
    const lines = index.split('\n');
    expect(
      lines.filter((line) => line.includes('idempotencyMiddleware') && line.includes('passkey'))
    ).toEqual([]);
    const block = index.slice(
      index.indexOf("'/api/admin/users/:id/passkey-enrolment-links',"),
      index.indexOf('adminUserPasskeyEnrolmentLinkRevokeHandler\n);')
    );
    expect(block).toContain('mgmt_admin_user_passkey_enrolment_link');
    expect(block).not.toContain('idempotencyMiddleware');
  });
});
