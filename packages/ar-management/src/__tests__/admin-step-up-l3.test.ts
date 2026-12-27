/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-return -- JSON answers and stored rows, read as they come */
/**
 * Two-person approval of an admin operation (step-up L3), end to end: the real session middleware,
 * gate wrapper, step-up and approvals routers on the real Admin schema. Stood in for: the
 * challenge store (in memory, one use per entry) and the audit log store (its rows are collected).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import {
  AdminAuditLogRepository,
  adminAuthMiddleware,
  type AdminAuditLogCreateInput,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { requireAdminStepUp } from '../admin-step-up-gate';
import {
  applyApprovalDecisionForRequest,
  syncElevationGrantsForRequest,
} from '../approval-workflow';
import { issueApprovalCompletionArtifact } from '../approval-completion-artifact';
import { adminApprovalsRouter } from '../routes/admin-management/admin-approvals';
import { adminGroupsRouter } from '../routes/admin-management/admin-groups';
import { adminRolesRouter } from '../routes/admin-management/admin-roles';
import { adminUsersRouter } from '../routes/admin-management/admins';
import { myStepUpRouter } from '../routes/admin-management/my-step-up';
import { gateStepUpSettingsPatch } from '../routes/settings-v2/step-up-settings';
import { approvalArtifactsRouter } from '../routes/approval-artifacts';
import {
  createTokenKit,
  insertRole,
  openAdminDatabase,
  sqliteAdapter,
  type AdapterHooks,
} from './helpers/admin-authority-fixture';
import type { SQLiteDatabase } from './test-sqlite';

const TENANT = 'tenant-a';
const OTHER = 'tenant-b';
const START = 1_800_000_000_000;
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const RECEIPT = 'authrim-step-up-receipt';
const KINDS = 'security.admin_second_factor_allowed_kinds';

type Json = Record<string, any>;
interface Person {
  id: string;
  cookie: string;
  sessionId: string;
}

let db: SQLiteDatabase;
let hooks: AdapterHooks;
let env: Record<string, unknown>;
let app: Hono<{ Bindings: Env }>;
let audits: AdminAuditLogCreateInput[];
let failAudit: (action: string) => boolean;
let challenges: Map<string, Json>;
let security: Json;
/** The settings document a PATCH changes, where the copy the gate reads (`security`) differs. */
let saved: Json | null;
/** How often the operation really ran. */
let performed: number;

const challengeStore = {
  storeChallengeRpc: async (request: Json) => {
    challenges.set(String(request.id), {
      ...request,
      createdAt: Date.now(),
      expiresAt: Date.now() + Number(request.ttl) * 1000,
      consumed: false,
    });
  },
  getChallengeRpc: async (id: string) => challenges.get(id) ?? null,
  consumeChallengeRpc: async ({ id, type }: { id: string; type: string }) => {
    const stored = challenges.get(id);
    if (stored?.type !== type) throw new Error('missing');
    challenges.delete(id);
    return stored;
  },
};

function person(
  id: string,
  roles: string[],
  options: { factor?: boolean; name?: string; tenant?: string } = {}
): Person {
  const sessionId = `secret-session-${id}`;
  const tenant = options.tenant ?? TENANT;
  const now = Date.now();
  db.prepare(
    `INSERT INTO admin_users (id, tenant_id, email, name, is_active, status, created_at, updated_at)
     VALUES (?, ?, ?, ?, 1, 'active', ?, ?)`
  ).run(id, tenant, `${id}@example.test`, options.name ?? null, now, now);
  if (options.factor !== false) {
    db.prepare(
      `INSERT INTO admin_credentials (id, tenant_id, admin_user_id, factor_role, status,
         credential_id, public_key, created_at, updated_at)
       VALUES (?, ?, ?, 'second_factor_webauthn', 'active', ?, 'cGs=', ?, ?)`
    ).run(`factor-${id}`, tenant, id, `cred-${id}`, now, now);
  }
  db.prepare(
    `INSERT INTO admin_sessions (id, tenant_id, admin_user_id, created_at, expires_at, mfa_verified)
     VALUES (?, ?, ?, ?, ?, 1)`
  ).run(sessionId, tenant, id, now - HOUR, now + 100 * HOUR);
  roles.forEach((role, index) =>
    db
      .prepare(
        `INSERT INTO admin_role_assignments (id, tenant_id, admin_user_id, admin_role_id, scope_type, scope_id, created_at)
         VALUES (?, ?, ?, ?, 'tenant', ?, ?)`
      )
      .run(`${id}-${index}`, tenant, id, role, tenant, now)
  );
  return { id, sessionId, cookie: `authrim_admin_session=${sessionId}` };
}

/** The session verifies its passkey and security key now. */
function verify(who: Person): void {
  db.prepare(
    `UPDATE admin_sessions SET passkey_verified_at = ?, second_factor_id = ?, second_factor_verified_at = ?
      WHERE id = ?`
  ).run(Date.now(), `factor-${who.id}`, Date.now(), who.sessionId);
}

async function call(
  who: Person | { token: string },
  method: string,
  path: string,
  body?: unknown,
  headers: Record<string, string> = {}
): Promise<{ status: number; json: Json }> {
  const response = await app.request(
    path,
    {
      method,
      headers: {
        'content-type': 'application/json',
        'X-Tenant-Id': TENANT,
        ...('token' in who ? { Authorization: `Bearer ${who.token}` } : { Cookie: who.cookie }),
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    },
    env
  );
  const text = await response.text();
  try {
    return { status: response.status, json: JSON.parse(text) as Json };
  } catch {
    return { status: response.status, json: { raw: text } };
  }
}

const setSecurity = (values: Json) => {
  security = {
    'security.admin_step_up_overrides': { 'client.trust.activate': 'L3' },
    ...values,
  };
};

const operate = (who: Person, params: Json = { change: 1 }, receipt?: string) =>
  call(who, 'POST', '/operate', params, receipt ? { [RECEIPT]: receipt } : {});
const ME = '/api/admin/me/step-up';
const file = (who: Person, stepUpId: string, note?: string) =>
  call(who, 'POST', `${ME}/approvals`, { step_up_id: stepUpId, ...(note ? { note } : {}) });
const own = (who: Person, id: string) => call(who, 'GET', `${ME}/approvals/${id}`);
const withdraw = (who: Person, id: string) => call(who, 'POST', `${ME}/approvals/${id}/cancel`, {});
const redeem = (who: Person, stepUpId: string, tenant = TENANT) =>
  call(who, 'POST', `${ME}/receipts`, { step_up_id: stepUpId }, { 'X-Tenant-Id': tenant });
const detail = (who: Person, id: string) => call(who, 'GET', `/api/admin/approvals/${id}`);

const rowOf = (publicId: string) =>
  db.prepare('SELECT * FROM approval_requests WHERE public_request_id = ?').get(publicId) as Json;
const stepOf = (publicId: string) => (JSON.parse(rowOf(publicId).approvals_json) as Json[])[0];
const notices = (key?: string) =>
  (db.prepare('SELECT * FROM admin_notices ORDER BY admin_user_id').all() as Json[]).filter(
    (row) => !key || row.message_key === key
  );
const actions = () => audits.map((row) => row.action);

/** Decide with the approver's own step-up, as the console does it. */
async function decide(
  who: Person,
  id: string,
  decision: 'approve' | 'deny' = 'approve',
  body: Json = {},
  tenant = TENANT
) {
  const there = { 'X-Tenant-Id': tenant };
  const path = `/api/admin/approvals/${id}/steps/${String(stepOf(id).id)}/${decision}`;
  const first = await call(who, 'POST', path, body, there);
  if (first.json.error !== 'step_up_required') return first;
  const receipt = await redeem(who, first.json.step_up_id, tenant);
  if (receipt.status !== 200) return receipt;
  return call(who, 'POST', path, body, { ...there, [RECEIPT]: receipt.json.step_up_receipt });
}

let operator: Person;
let boss: Person;

/** The operator, verified, refused with L3 and their request filed. */
async function filed(params?: Json, note?: string) {
  verify(operator);
  const refusal = await operate(operator, params);
  expect(refusal.json).toMatchObject({ error: 'step_up_required', required_level: 'L3' });
  const request = await file(operator, refusal.json.step_up_id, note);
  expect(request.status).toBe(201);
  return { id: String(request.json.approval_request_id), stepUpId: refusal.json.step_up_id };
}

async function approved(params?: Json) {
  const request = await filed(params);
  verify(boss);
  expect((await decide(boss, request.id)).status).toBe(200);
  return request;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: START });
  db = openAdminDatabase();
  hooks = {};
  audits = [];
  failAudit = () => false;
  challenges = new Map();
  performed = 0;
  saved = null;
  setSecurity({});
  vi.spyOn(AdminAuditLogRepository.prototype, 'createAuditLog').mockImplementation(async (row) => {
    if (failAudit(row.action)) throw new Error('log store down');
    audits.push(row);
    return row as never;
  });
  env = {
    DB_ADMIN: sqliteAdapter(db, hooks),
    SETTINGS: {
      get: async (key: string) =>
        [TENANT, OTHER].some((tenant) => key === `settings:tenant:${tenant}:security`)
          ? JSON.stringify(security)
          : null,
    },
    CHALLENGE_STORE: { idFromName: (name: string) => name, get: () => challengeStore },
  };
  insertRole(db, {
    id: 'role-lead',
    name: 'lead',
    permissions: ['admin:approvals:read', 'admin:approvals:approve'],
    hierarchy: 40,
  });
  operator = person('operator', ['role_ar_support'], { name: 'Olive Operator' });
  boss = person('boss', ['role_ar_tenant_admin']);

  app = new Hono<{ Bindings: Env }>();
  app.use('*', async (c, next) => {
    (c as unknown as { set(key: string, value: unknown): void }).set(
      'tenantId',
      c.req.header('X-Tenant-Id') ?? TENANT
    );
    await next();
  });
  app.route('/api/admin/me/step-up', myStepUpRouter);
  app.route('/api/admin/approvals', adminApprovalsRouter);
  app.route('/api/approval-artifacts', approvalArtifactsRouter);
  app.route('/api/admin/admins', adminUsersRouter);
  app.route('/api/admin/admin-roles', adminRolesRouter);
  app.route('/api/admin/admin-groups', adminGroupsRouter);
  app.use('/operate', adminAuthMiddleware({}));
  app.post('/operate', async (c) => {
    const params = await c.req.json<Json>();
    const refused = await requireAdminStepUp(c as never, {
      operation: 'client.trust.activate',
      targetTenantId: typeof params.tenant === 'string' ? params.tenant : TENANT,
      targetIds: ['client-1'],
      params,
      approvalSummary: { client_id: 'client-1', client_name: 'Shop' },
    });
    if (refused) return refused;
    performed += 1;
    return c.json({ done: true });
  });
  // The gate of a Settings PATCH that allows authenticator apps as a second factor.
  app.use('/allow-totp', adminAuthMiddleware({}));
  app.post('/allow-totp', async (c) => {
    const after = { ...security, [KINDS]: ['hardware', 'totp'] };
    const refused = await gateStepUpSettingsPatch({
      c: c as never,
      manager: {
        patch: async () => ({ candidate: { before: security, after } }),
        getAll: async () => ({ values: security, inherited: { values: {} } }),
      } as never,
      category: 'security',
      scope: { type: 'tenant', id: TENANT },
      targetTenantId: TENANT,
      body: { ifMatch: '1', set: { [KINDS]: after[KINDS] } },
      actor: 'operator',
    });
    return refused ?? c.json({ saved: true });
  });
  // A Settings PATCH of the policy: gated against what is stored, stored only once let through.
  app.use('/policy', adminAuthMiddleware({}));
  app.post('/policy', async (c) => {
    const change = await c.req.json<Json>();
    const before = saved ?? security;
    const after = { ...before, ...change };
    const refused = await gateStepUpSettingsPatch({
      c: c as never,
      manager: {
        patch: async () => ({ candidate: { before, after } }),
        getAll: async () => ({ values: before, inherited: { values: {} } }),
      } as never,
      category: 'security',
      scope: { type: 'tenant', id: TENANT },
      targetTenantId: TENANT,
      body: { ifMatch: '1', set: change },
      actor: 'operator',
    });
    if (refused) return refused;
    security = after;
    return c.json({ saved: true });
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('an operation that needs a second admin', () => {
  it('runs once, after another admin approved exactly it', async () => {
    verify(operator);
    const refusal = await operate(operator);
    expect(refusal.status).toBe(403);
    expect(refusal.json).toMatchObject({
      error: 'step_up_required',
      required_level: 'L3',
      missing: [],
      approval: { status: 'none', request_id: null, expires_at: null, form: null },
    });
    // The operator's own checks alone give no receipt.
    const early = await redeem(operator, refusal.json.step_up_id);
    expect(early.status).toBe(409);
    expect(early.json).toMatchObject({
      error: 'step_up_approval_required',
      approval: { status: 'none' },
    });

    const request = await file(operator, refusal.json.step_up_id, ' for the launch ');
    expect(request.status).toBe(201);
    expect(request.json).toEqual({
      approval_request_id: expect.any(String),
      status: 'pending',
      expires_at: START + HOUR,
      operation: 'client.trust.activate',
      target_tenant_id: TENANT,
      approver_count: 1,
    });
    const id = String(request.json.approval_request_id);
    expect(rowOf(id)).toMatchObject({
      request_surface: 'admin_step_up',
      requester_subject_id: 'operator',
      status: 'pending',
      reason_note: 'for the launch',
    });
    expect(notices()).toEqual([
      expect.objectContaining({
        scope_type: 'admin_user',
        admin_user_id: 'boss',
        severity: 'high',
        category: 'admin_step_up',
        message_key: 'step_up_approval_requested',
        link: `/admin/approvals/${id}?tenant=${TENANT}`,
        required_permission: null,
        source_ref: rowOf(id).id,
        deduplication_key: `asu:${rowOf(id).id}:boss`,
        expires_at: START + HOUR,
        resolved_at: null,
      }),
    ]);
    expect(JSON.parse(notices()[0].params_json)).toEqual({
      operator: 'Olive Operator',
      operation: 'client.trust.activate',
    });
    expect((await redeem(operator, refusal.json.step_up_id)).json).toMatchObject({
      error: 'step_up_approval_required',
      approval: { status: 'pending', request_id: id, expires_at: START + HOUR },
    });

    // What the approver sees.
    const seen = await detail(boss, id);
    expect(seen.json.step_up).toEqual({
      operation: 'client.trust.activate',
      operator: { id: 'operator', email: 'operator@example.test' },
      display: { client_id: 'client-1', client_name: 'Shop' },
      can_approve: true,
      form_if_approved: 'escalation',
      refusal_reason: null,
      status: 'pending',
      use_before: null,
    });

    // Without the approver's own step-up there is no approval.
    const path = `/api/admin/approvals/${id}/steps/${String(stepOf(id).id)}/approve`;
    const unproven = await call(boss, 'POST', path, {});
    expect(unproven.status).toBe(403);
    expect(unproven.json).toMatchObject({ error: 'step_up_required', required_level: 'L2' });
    expect((await redeem(boss, unproven.json.step_up_id)).json).toMatchObject({
      error: 'step_up_evidence_required',
      missing: ['passkey', 'second_factor'],
    });
    expect(rowOf(id).status).toBe('pending');

    verify(boss);
    const proof = await redeem(boss, unproven.json.step_up_id);
    expect(proof.json).toMatchObject({ level: 'L2' });
    const decision = await call(
      boss,
      'POST',
      path,
      { reason_note: 'ok' },
      {
        [RECEIPT]: proof.json.step_up_receipt,
      }
    );
    expect(decision.status).toBe(200);
    expect(decision.json).toMatchObject({
      status: 'approved',
      grants: [],
      approvals: [
        {
          status: 'approved',
          subject_id: 'boss',
          method: 'admin_step_up_l2',
          relation_type: 'escalation',
        },
      ],
    });
    expect(notices('step_up_approval_requested')[0].resolved_at).toBe(START);
    const completed = notices('step_up_approval_completed');
    expect(completed.map((row) => row.admin_user_id)).toEqual(['boss', 'operator']);
    for (const row of completed) {
      expect(row).toMatchObject({ severity: 'info', resolved_at: null, required_permission: null });
      expect(JSON.parse(row.params_json)).toEqual({
        operator: 'Olive Operator',
        approver: 'boss@example.test',
        operation: 'client.trust.activate',
        form: 'escalation',
      });
    }
    expect((await own(operator, id)).json).toEqual({
      approval_request_id: id,
      status: 'approved',
      operation: 'client.trust.activate',
      expires_at: START + HOUR,
      decided_at: START,
      use_before: START + 15 * MINUTE,
      form: 'escalation',
      approver: { id: 'boss', email: 'boss@example.test' },
    });

    // The operator comes back: the operation names the approval, and its new step-up spends it.
    const back = await operate(operator);
    expect(back.json.approval).toEqual({
      status: 'approved',
      request_id: id,
      expires_at: START + 15 * MINUTE,
      form: 'escalation',
    });
    const receipt = await redeem(operator, back.json.step_up_id);
    expect(receipt.json).toMatchObject({ level: 'L3' });
    expect(stepOf(id).used_at).toBe(START);
    expect(performed).toBe(0);
    expect((await operate(operator, { change: 1 }, receipt.json.step_up_receipt)).status).toBe(200);
    expect(performed).toBe(1);

    // Neither the receipt nor the approval works again.
    const replay = await operate(operator, { change: 1 }, receipt.json.step_up_receipt);
    expect(replay.json).toMatchObject({ required_level: 'L3', approval: { status: 'none' } });
    expect((await redeem(operator, replay.json.step_up_id)).status).toBe(409);
    expect(performed).toBe(1);
    expect((await own(operator, id)).json.status).toBe('used');
    expect((await detail(boss, id)).json.approvals[0].used_at).toBe(START);

    expect(actions()).toEqual([
      'admin.step_up.approval_request_started',
      'admin.step_up.approval_requested',
      'admin.step_up.receipt_issued',
      'admin.step_up.approval_approve_started',
      'admin.step_up.approval_approved',
      'admin.step_up.approval_redeemed',
      'admin.step_up.receipt_issued',
      'admin.step_up.approval_used',
    ]);
    expect(audits.at(-1)).toMatchObject({
      tenant_id: TENANT,
      admin_user_id: 'operator',
      resource_type: 'approval_request',
      resource_id: id,
      metadata: {
        operation: 'client.trust.activate',
        operator_id: 'operator',
        approver_id: 'boss',
        form: 'escalation',
        method: 'admin_step_up_l2',
        request_id: id,
      },
    });
    // No grant, and no session ID anywhere a person can read.
    expect(db.prepare('SELECT COUNT(*) AS n FROM elevation_grants').get()).toEqual({ n: 0 });
    for (const stored of [rowOf(id), notices(), audits]) {
      expect(JSON.stringify(stored)).not.toContain('secret-session');
    }
  });

  it('answers a second filing with the open request, and tells nobody again', async () => {
    const { id, stepUpId } = await filed();
    const again = await file(operator, stepUpId);
    expect(again.status).toBe(200);
    expect(again.json).toMatchObject({ approval_request_id: id, status: 'pending' });
    expect(notices()).toHaveLength(1);
    expect(actions().filter((action) => action.endsWith('approval_requested'))).toHaveLength(1);
  });

  it('does not carry an approval over to a changed operation', async () => {
    await approved({ change: 1 });
    const other = await operate(operator, { change: 2 });
    expect(other.json.approval.status).toBe('none');
    expect((await redeem(operator, other.json.step_up_id)).json.error).toBe(
      'step_up_approval_required'
    );
  });

  it('files nothing without the operator’s own fresh checks and registered factor', async () => {
    const refusal = await operate(operator);
    const stale = await file(operator, refusal.json.step_up_id);
    expect(stale.status).toBe(403);
    expect(stale.json).toMatchObject({
      error: 'step_up_evidence_required',
      missing: ['passkey', 'second_factor'],
    });
    verify(operator);
    db.exec(
      `UPDATE admin_credentials SET status = 'revoked', revoked_at = 1 WHERE id = 'factor-operator'`
    );
    expect((await file(operator, refusal.json.step_up_id)).json).toMatchObject({
      error: 'step_up_evidence_required',
      missing: ['second_factor'],
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM approval_requests').get()).toEqual({ n: 0 });
  });

  it('refuses an unknown step-up, another admin’s, and one that needs no approval', async () => {
    verify(operator);
    verify(boss);
    expect((await file(operator, 'asr_unknown')).json.error).toBe('invalid_step_up');
    const refusal = await operate(operator);
    expect((await file(boss, refusal.json.step_up_id)).json.error).toBe('invalid_step_up');
    // The tenant's top is left out of L3 by default, so the same operation asks L2 of them.
    const theirs = await operate(boss);
    expect(theirs.json.required_level).toBe('L2');
    expect((await file(boss, theirs.json.step_up_id)).json.error).toBe(
      'step_up_approval_not_required'
    );
    // Lowered after the refusal.
    setSecurity({ 'security.admin_step_up_overrides': {} });
    expect((await file(operator, refusal.json.step_up_id)).json.error).toBe(
      'step_up_approval_not_required'
    );
  });

  it('limits how many requests wait at once', async () => {
    setSecurity({ 'security.admin_step_up_l3_max_open_requests': 1 });
    await filed({ change: 1 });
    const next = await operate(operator, { change: 2 });
    const limited = await file(operator, next.json.step_up_id);
    expect(limited.status).toBe(429);
    expect(limited.json.error).toBe('step_up_approval_limit');
    expect(db.prepare('SELECT COUNT(*) AS n FROM approval_requests').get()).toEqual({ n: 1 });
    expect(notices()).toHaveLength(1);
  });

  it('leaves one request, and one set of notices, of two filings at once', async () => {
    verify(operator);
    const refusal = await operate(operator);
    let first: { status: number; json: Json } | undefined;
    // Lands after the second filing's checks and before its insert.
    hooks.beforeBatch = async () => {
      first = await file(operator, refusal.json.step_up_id);
    };
    const second = await file(operator, refusal.json.step_up_id);
    expect(first?.status).toBe(201);
    expect(second.status).toBe(200);
    expect(second.json).toEqual(first?.json);
    expect(db.prepare('SELECT COUNT(*) AS n FROM approval_requests').get()).toEqual({ n: 1 });
    expect(notices()).toHaveLength(1);
    expect(actions().filter((action) => action.endsWith('approval_requested'))).toHaveLength(1);
  });

  it('keeps the limit when two filings for different operations arrive at once', async () => {
    setSecurity({ 'security.admin_step_up_l3_max_open_requests': 1 });
    verify(operator);
    const one = await operate(operator, { change: 1 });
    const two = await operate(operator, { change: 2 });
    let first: { status: number } | undefined;
    hooks.beforeBatch = async () => {
      first = await file(operator, one.json.step_up_id);
    };
    const second = await file(operator, two.json.step_up_id);
    expect(first?.status).toBe(201);
    expect(second.status).toBe(429);
    expect(second.json.error).toBe('step_up_approval_limit');
    expect(db.prepare('SELECT COUNT(*) AS n FROM approval_requests').get()).toEqual({ n: 1 });
    expect(notices()).toHaveLength(1);
    expect(actions().filter((action) => action.endsWith('approval_requested'))).toHaveLength(1);
  });

  it('files nothing when the record cannot be written, or the batch fails', async () => {
    verify(operator);
    const refusal = await operate(operator);
    failAudit = () => true;
    const refused = await file(operator, refusal.json.step_up_id);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('step_up_unavailable');
    failAudit = () => false;
    db.exec('ALTER TABLE admin_notices RENAME TO admin_notices_away');
    expect((await file(operator, refusal.json.step_up_id)).status).toBe(503);
    expect(db.prepare('SELECT COUNT(*) AS n FROM approval_requests').get()).toEqual({ n: 0 });
  });
});

describe('where an approval stands, on the request’s detail', () => {
  const stepUpOf = async (id: string) => (await detail(boss, id)).json.step_up;

  it('can be used until the tenant’s current use window ends, then has expired', async () => {
    setSecurity({ 'security.admin_step_up_l3_approval_use_window_seconds': 600 });
    const { id } = await approved();
    expect(await stepUpOf(id)).toMatchObject({
      status: 'approved',
      use_before: START + 10 * MINUTE,
    });

    vi.setSystemTime(START + 10 * MINUTE);
    expect(await stepUpOf(id)).toMatchObject({
      status: 'expired',
      use_before: START + 10 * MINUTE,
    });

    // A longer window set since then counts, as it does when the approval is used.
    setSecurity({ 'security.admin_step_up_l3_approval_use_window_seconds': 1_800 });
    expect(await stepUpOf(id)).toMatchObject({
      status: 'approved',
      use_before: START + 30 * MINUTE,
    });
  });

  it('is used once the operator has used it', async () => {
    const { id } = await approved();
    verify(operator);
    const back = await operate(operator);
    const receipt = await redeem(operator, back.json.step_up_id);
    expect((await operate(operator, { change: 1 }, receipt.json.step_up_receipt)).status).toBe(200);
    expect(await stepUpOf(id)).toMatchObject({ status: 'used' });
  });
});

describe('who may decide', () => {
  it('never the operator, whatever their rank', async () => {
    setSecurity({
      'security.admin_step_up_l3_include_top_rank': true,
      'security.admin_step_up_l3_approver_rank': 'peers_allowed',
    });
    const second = person('boss-2', ['role_ar_tenant_admin']);
    operator = boss;
    const { id } = await filed();
    const mine = await decide(boss, id);
    expect(mine.status).toBe(409);
    expect(mine.json.error).toBe('self_approval_not_allowed');
    expect((await decide(boss, id, 'deny')).json.error).toBe('self_approval_not_allowed');
    expect((await detail(boss, id)).json.step_up).toMatchObject({
      can_approve: false,
      refusal_reason: 'self',
    });
    verify(second);
    expect((await decide(second, id)).status).toBe(200);
    expect(stepOf(id).relation_type).toBe('peer');
  });

  it.each(['rank', 'scope', 'second_factor', 'permission'] as const)(
    'refuses an admin for their %s, to approve and to deny',
    async (reason) => {
      let other: Person;
      if (reason === 'rank') {
        other = person('lead', ['role_ar_support', 'role-lead']);
      } else if (reason === 'scope') {
        setSecurity({
          'security.admin_step_up_l3_approver_scope': 'operator_groups',
          'security.admin_step_up_l3_approver_rank': 'peers_allowed',
        });
        other = person('lead', ['role_ar_support', 'role-lead']);
      } else {
        other = person('lead', ['role_ar_tenant_admin'], { factor: reason !== 'second_factor' });
      }
      const { id } = await filed();
      if (reason === 'permission') {
        // Read by the decision only: the session was let in while the role still allowed it.
        hooks.beforeQuery = {
          match: /approval_requests/,
          run: async () => {
            db.prepare(
              `UPDATE admin_role_assignments SET admin_role_id = 'role_ar_support' WHERE admin_user_id = 'lead'`
            ).run();
          },
        };
      }
      const path = `/api/admin/approvals/${id}/steps/${String(stepOf(id).id)}`;
      const refused = await call(other, 'POST', `${path}/approve`, {});
      expect(refused.status).toBe(403);
      expect(refused.json).toMatchObject({ error: 'step_up_approver_not_eligible', reason });
      if (reason !== 'permission') {
        expect((await call(other, 'POST', `${path}/deny`, {})).json).toMatchObject({ reason });
      }
      expect((await detail(other, id)).json.step_up).toMatchObject({
        can_approve: false,
        form_if_approved: null,
        refusal_reason: reason,
      });
      expect(rowOf(id).status).toBe('pending');
    }
  );

  it('goes by the rules at the moment of the decision', async () => {
    setSecurity({ 'security.admin_step_up_l3_approver_rank': 'peers_allowed' });
    const lead = person('lead', ['role_ar_support', 'role-lead']);
    const { id } = await filed();
    expect(notices().map((row) => row.admin_user_id)).toEqual(['boss', 'lead']);
    setSecurity({});
    verify(lead);
    expect((await decide(lead, id)).json).toMatchObject({
      error: 'step_up_approver_not_eligible',
      reason: 'rank',
    });
  });

  it.each([
    { method: 'passkey' },
    { transport_channel: 'x' },
    { transport_summary: {} },
    { transport_detail: { request: {} } },
  ])('refuses a body that names a proof (%j)', async (body) => {
    const { id } = await filed();
    verify(boss);
    for (const decision of ['approve', 'deny'] as const) {
      expect((await decide(boss, id, decision, body)).status).toBe(400);
    }
    expect(rowOf(id).status).toBe('pending');
  });

  it('denies without a step-up, and tells the operator', async () => {
    const { id } = await filed();
    const denied = await decide(boss, id, 'deny', { reason_note: 'not now' });
    expect(denied.status).toBe(200);
    expect(denied.json.status).toBe('denied');
    expect(stepOf(id)).toMatchObject({ status: 'denied', subject_id: 'boss', method: null });
    expect(notices('step_up_approval_requested')[0].resolved_at).toBe(START);
    expect(notices('step_up_approval_denied')).toEqual([
      expect.objectContaining({ admin_user_id: 'operator', severity: 'info' }),
    ]);
    expect((await own(operator, id)).json.status).toBe('denied');
    expect((await operate(operator)).json.approval.status).toBe('none');
    expect((await decide(boss, id)).json.error).toBe('approval_request_not_pending');
    expect(actions()).toContain('admin.step_up.approval_denied');
  });

  it('decides once: a decision that lost writes nothing', async () => {
    const second = person('boss-2', ['role_ar_tenant_admin']);
    const { id } = await filed();
    verify(boss);
    verify(second);
    let other: { status: number } | undefined;
    // Armed at the first decision's last read, so the other one lands before its batch.
    hooks.beforeQuery = {
      match: /FROM admin_users WHERE id IN/,
      run: async () => {
        hooks.beforeBatch = async () => {
          other = await decide(second, id, 'deny');
        };
      },
    };
    const lost = await decide(boss, id);
    expect(other?.status).toBe(200);
    expect(lost.status).toBe(409);
    expect(lost.json.error).toBe('approval_step_not_pending');
    expect(rowOf(id).status).toBe('denied');
    expect(notices('step_up_approval_completed')).toEqual([]);
    expect(audits.find((row) => row.action === 'admin.step_up.approval_approved')?.result).toBe(
      'failure'
    );
  });

  it('decides nothing when the record cannot be written', async () => {
    const { id } = await filed();
    verify(boss);
    failAudit = (action) => action.includes('approval_');
    for (const decision of ['approve', 'deny'] as const) {
      const refused = await decide(boss, id, decision);
      expect(refused.status).toBe(503);
      expect(refused.json.error).toBe('step_up_unavailable');
    }
    expect(rowOf(id).status).toBe('pending');
    expect(notices('step_up_approval_requested')[0].resolved_at).toBeNull();
  });

  it('decides nothing after the deadline, and the request reads as expired', async () => {
    const { id } = await filed();
    vi.setSystemTime(START + HOUR);
    verify(boss);
    expect((await decide(boss, id)).json.error).toBe('approval_request_expired');
    expect((await own(operator, id)).json.status).toBe('expired');
    expect((await withdraw(operator, id)).json.error).toBe('approval_request_not_cancellable');
  });

  it('lets no machine token file or decide', async () => {
    const { id, stepUpId } = await filed();
    const kit = await createTokenKit();
    Object.assign(env, kit.env);
    const now = Date.now();
    const permissions = '["*"]';
    const scopes = JSON.stringify([{ scope_mode: 'allow', tenant_id: TENANT }]);
    const columns = (table: string) =>
      (db.prepare(`PRAGMA table_info(${table})`).all() as Json[]).filter(
        (column) => column.notnull && column.dflt_value === null
      );
    const insert = (table: string, values: Json) => {
      const row = Object.fromEntries(
        columns(table).map((column) => [
          column.name,
          String(column.type).toUpperCase().startsWith('TEXT') ? 'x' : now,
        ])
      );
      const all = { ...row, ...values };
      db.prepare(
        `INSERT INTO ${table} (${Object.keys(all).join(', ')}) VALUES (${Object.keys(all)
          .map(() => '?')
          .join(', ')})`
      ).run(...Object.values<string | number>(all));
    };
    insert('admin_machine_principals', {
      id: 'machine-1',
      principal_type: 'automation',
      status: 'active',
      permissions_json: permissions,
      tenant_scopes_json: scopes,
    });
    insert('admin_machine_credentials', {
      id: 'credential-1',
      alg: 'RS256',
      principal_id: 'machine-1',
      status: 'active',
      permissions_json: permissions,
      tenant_scopes_json: scopes,
    });
    const token = await kit.sign(db, 'credential-1', ['*'], [TENANT]);
    const step = `/api/admin/approvals/${id}/steps/${String(stepOf(id).id)}`;
    for (const [path, body] of [
      [`${ME}/approvals`, { step_up_id: stepUpId }],
      [`${step}/approve`, {}],
      [`${step}/deny`, {}],
    ] as const) {
      const refused = await call({ token }, 'POST', path, body);
      expect([path, refused.status, refused.json.error]).toEqual([
        path,
        403,
        'step_up_human_required',
      ]);
    }
    expect(rowOf(id).status).toBe('pending');
  });
});

describe('spending an approval', () => {
  it('refuses one whose approver may no longer approve, and closes it', async () => {
    person('boss-2', ['role_ar_tenant_admin']);
    const { id, stepUpId } = await approved();
    db.exec(`UPDATE admin_users SET status = 'suspended' WHERE id = 'boss'`);
    const stale = await redeem(operator, stepUpId);
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('step_up_approval_stale');
    expect(rowOf(id).status).toBe('cancelled');
    expect(actions().slice(-2)).toEqual([
      'admin.step_up.approval_cancel_started',
      'admin.step_up.approval_cancelled',
    ]);
    expect(audits.at(-2)?.metadata).toMatchObject({
      cancelled_by: 'system',
      reason_code: 'approver_no_longer_eligible',
      was: 'approved',
    });
    expect((await operate(operator)).json.approval.status).toBe('none');
  });

  it('gives no receipt, and leaves the approval, when closing it cannot be recorded', async () => {
    person('boss-2', ['role_ar_tenant_admin']);
    const { id, stepUpId } = await approved();
    db.exec(`UPDATE admin_users SET status = 'suspended' WHERE id = 'boss'`);
    failAudit = (action) => action === 'admin.step_up.approval_cancel_started';
    const refused = await redeem(operator, stepUpId);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('step_up_unavailable');
    expect(rowOf(id).status).toBe('approved');
    expect(stepOf(id).used_at).toBeUndefined();
  });

  it('goes by the tenant’s current rules, also for the approver’s rank', async () => {
    setSecurity({ 'security.admin_step_up_l3_approver_rank': 'peers_allowed' });
    const lead = person('lead', ['role_ar_support', 'role-lead']);
    const { id, stepUpId } = await filed();
    verify(lead);
    expect((await decide(lead, id)).json.approvals[0].relation_type).toBe('peer');
    setSecurity({});
    expect((await redeem(operator, stepUpId)).json.error).toBe('step_up_approval_stale');
  });

  /** The approver's session verified an authenticator app; they hold a security key as well. */
  async function approvedWithTotp() {
    setSecurity({ [KINDS]: ['hardware', 'totp'] });
    db.prepare(
      `INSERT INTO admin_credentials (id, tenant_id, admin_user_id, factor_role, status,
         totp_secret_encrypted, secret_key_version, created_at, updated_at)
       VALUES ('totp-boss', ?, 'boss', 'second_factor_totp', 'active', 'secret', 1, ?, ?)`
    ).run(TENANT, Date.now(), Date.now());
    const request = await filed();
    verify(boss);
    db.prepare(`UPDATE admin_sessions SET second_factor_id = 'totp-boss' WHERE id = ?`).run(
      boss.sessionId
    );
    const decision = await decide(boss, request.id);
    expect(decision.status).toBe(200);
    expect(stepOf(request.id).approver_factor_id).toBe('totp-boss');
    return { ...request, decision };
  }

  it('records the factor of the approval, for the audit log only', async () => {
    const { id, stepUpId, decision } = await approvedWithTotp();
    for (const shown of [
      decision,
      await detail(boss, id),
      await own(operator, id),
      await operate(operator),
      await redeem(operator, stepUpId),
      notices(),
    ]) {
      expect(JSON.stringify(shown)).not.toMatch(/totp-boss|approver_factor/);
    }
    expect(stepOf(id).used_at).toBe(START);
    expect(
      audits.find((row) => row.action === 'admin.step_up.approval_approved')?.metadata
    ).toMatchObject({ approver_factor_id: 'totp-boss' });
  });

  it.each([
    [
      'the tenant no longer allows its kind, though the approver has another factor',
      () => setSecurity({ [KINDS]: ['hardware'] }),
    ],
    [
      'it was revoked, though the approver has another factor',
      () =>
        db.exec(
          `UPDATE admin_credentials SET status = 'revoked', revoked_at = 1 WHERE id = 'totp-boss'`
        ),
    ],
  ])('refuses an approval whose factor stopped counting: %s', async (_name, change) => {
    const { id, stepUpId } = await approvedWithTotp();
    change();
    const stale = await redeem(operator, stepUpId);
    expect(stale.status).toBe(409);
    expect(stale.json.error).toBe('step_up_approval_stale');
    expect(rowOf(id).status).toBe('cancelled');
    expect(stepOf(id).used_at).toBeUndefined();
    expect((await operate(operator)).json.approval.status).toBe('none');
  });

  it('refuses an approval that names no factor, and closes it', async () => {
    const { id, stepUpId } = await approved();
    const { approver_factor_id: _factor, ...step } = stepOf(id);
    db.prepare('UPDATE approval_requests SET approvals_json = ? WHERE public_request_id = ?').run(
      JSON.stringify([step]),
      id
    );
    expect((await redeem(operator, stepUpId)).json.error).toBe('step_up_approval_stale');
    expect(rowOf(id).status).toBe('cancelled');
  });

  it('refuses one past its use window', async () => {
    const { id } = await approved();
    vi.setSystemTime(START + 15 * MINUTE);
    verify(operator);
    const late = await operate(operator);
    expect(late.json.approval.status).toBe('none');
    expect((await redeem(operator, late.json.step_up_id)).json.error).toBe(
      'step_up_approval_required'
    );
    expect((await own(operator, id)).json.status).toBe('expired');
  });

  it('keeps the approval when the operation no longer needs one', async () => {
    const { id, stepUpId } = await approved();
    setSecurity({ 'security.admin_step_up_overrides': {} });
    expect((await redeem(operator, stepUpId)).json.error).toBe('step_up_approval_not_required');
    expect(stepOf(id).used_at).toBeUndefined();
  });

  it('gives one receipt to two redemptions at once', async () => {
    const { id, stepUpId } = await approved();
    const other = await operate(operator);
    let second: { status: number } | undefined;
    hooks.beforeExecute = {
      match: /UPDATE approval_requests/,
      run: async () => {
        second = await redeem(operator, other.json.step_up_id);
      },
    };
    const first = await redeem(operator, stepUpId);
    expect(second?.status).toBe(200);
    expect(first.status).toBe(409);
    expect(first.json.error).toBe('step_up_approval_required');
    expect(stepOf(id).used_at).toBe(START);
  });

  it('does not run the operation when its record cannot be written', async () => {
    const { stepUpId } = await approved();
    const receipt = await redeem(operator, stepUpId);
    failAudit = (action) => action === 'admin.step_up.approval_used';
    const refused = await operate(operator, { change: 1 }, receipt.json.step_up_receipt);
    expect(refused.status).toBe(503);
    expect(performed).toBe(0);
  });
});

describe('withdrawing a request', () => {
  it('is the operator’s to do, while it waits or is approved and unused', async () => {
    const { id } = await filed();
    expect((await withdraw(boss, id)).status).toBe(404);
    expect((await own(boss, id)).status).toBe(404);
    const done = await withdraw(operator, id);
    expect(done.status).toBe(200);
    expect(done.json).toEqual({ approval_request_id: id, status: 'cancelled' });
    expect(notices()[0].resolved_at).toBe(START);
    expect((await withdraw(operator, id)).json.error).toBe('approval_request_not_cancellable');
    verify(boss);
    expect((await decide(boss, id)).json.error).toBe('approval_request_not_pending');

    const next = await approved();
    expect((await withdraw(operator, next.id)).status).toBe(200);
    expect((await redeem(operator, next.stepUpId)).json.error).toBe('step_up_approval_required');
  });

  it('does not undo an approval that was used', async () => {
    const { id, stepUpId } = await approved();
    expect((await redeem(operator, stepUpId)).status).toBe(200);
    expect((await withdraw(operator, id)).json.error).toBe('approval_request_not_cancellable');
    const general = await call(boss, 'POST', `/api/admin/approvals/${id}/cancel`, {});
    expect(general.json.error).toBe('approval_request_not_cancellable');
    expect(rowOf(id).status).toBe('approved');
  });

  it('may be closed by an admin who manages approvals, under the same rules', async () => {
    const { id } = await filed();
    const closed = await call(boss, 'POST', `/api/admin/approvals/${id}/cancel`, {
      reason_code: 'duplicate',
    });
    expect(closed.status).toBe(200);
    expect(closed.json.status).toBe('cancelled');
    expect(notices()[0].resolved_at).toBe(START);
    expect(audits.at(-1)).toMatchObject({
      action: 'admin.step_up.approval_cancelled',
      metadata: { cancelled_by: 'boss', reason_code: 'duplicate' },
    });
    expect(audits.at(-2)).toMatchObject({
      action: 'admin.step_up.approval_cancel_started',
      tenant_id: TENANT,
      metadata: { cancelled_by: 'boss', reason_code: 'duplicate', was: 'pending' },
    });
  });

  it('changes nothing when the record cannot be written', async () => {
    const { id } = await approved();
    const before = JSON.stringify([rowOf(id), notices()]);
    failAudit = (action) => action === 'admin.step_up.approval_cancel_started';
    for (const refused of [
      await withdraw(operator, id),
      await call(boss, 'POST', `/api/admin/approvals/${id}/cancel`, {}),
    ]) {
      expect(refused.status).toBe(503);
      expect(refused.json.error).toBe('step_up_unavailable');
    }
    expect(JSON.stringify([rowOf(id), notices()])).toBe(before);
    expect(actions()).not.toContain('admin.step_up.approval_cancelled');
  });
});

describe('when nobody can approve', () => {
  beforeEach(() => {
    db.exec(`UPDATE admin_users SET status = 'suspended' WHERE id = 'boss'`);
  });

  it('goes ahead at L2 with one record and one notice', async () => {
    verify(operator);
    // The operator is the highest of the tenant now, so L3 has to include that rank.
    setSecurity({ 'security.admin_step_up_l3_include_top_rank': true });
    const refusal = await operate(operator);
    expect(refusal.json).toMatchObject({ required_level: 'L2' });
    expect(audits).toEqual([]);
    const receipt = await redeem(operator, refusal.json.step_up_id);
    expect((await operate(operator, { change: 1 }, receipt.json.step_up_receipt)).status).toBe(200);
    const fallback = audits.filter((row) => row.action === 'admin.step_up.approval_fallback');
    expect(fallback).toEqual([
      expect.objectContaining({
        tenant_id: TENANT,
        admin_user_id: 'operator',
        severity: 'warn',
        metadata: expect.objectContaining({ operation: 'client.trust.activate' }),
      }),
    ]);
    expect(notices()).toEqual([
      expect.objectContaining({
        scope_type: 'tenant',
        tenant_id: TENANT,
        severity: 'high',
        message_key: 'step_up_approval_fallback',
        required_permission: 'admin:admin_users:read',
        deduplication_key: `asu-fallback:${TENANT}:operator:client.trust.activate:2027-01-15`,
      }),
    ]);
    // Again the same day: another record, the same notice.
    const again = await operate(operator);
    const next = await redeem(operator, again.json.step_up_id);
    await operate(operator, { change: 1 }, next.json.step_up_receipt);
    expect(audits.filter((row) => row.action.endsWith('approval_fallback'))).toHaveLength(2);
    expect(notices()).toHaveLength(1);
  });

  it('refuses when that cannot be recorded', async () => {
    verify(operator);
    setSecurity({ 'security.admin_step_up_l3_include_top_rank': true });
    const refusal = await operate(operator);
    const receipt = await redeem(operator, refusal.json.step_up_id);
    failAudit = (action) => action.endsWith('approval_fallback');
    const refused = await operate(operator, { change: 1 }, receipt.json.step_up_receipt);
    expect(refused.status).toBe(503);
    expect(performed).toBe(0);
  });

  it('says so to a request filed for an earlier refusal', async () => {
    db.exec(`UPDATE admin_users SET status = 'active' WHERE id = 'boss'`);
    setSecurity({ 'security.admin_step_up_l3_include_top_rank': true });
    verify(operator);
    const refusal = await operate(operator);
    expect(refusal.json.required_level).toBe('L3');
    db.exec(`UPDATE admin_users SET status = 'suspended' WHERE id = 'boss'`);
    const refused = await file(operator, refusal.json.step_up_id);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toBe('step_up_approval_unavailable');
  });
});

describe('when those who could approve have no allowed second factor', () => {
  it('waits for them: narrowing the allowed kinds is no way around the second admin', async () => {
    // The approver has an authenticator app, the operator a security key.
    db.prepare(
      `UPDATE admin_credentials SET factor_role = 'second_factor_totp', credential_id = NULL,
         public_key = NULL, totp_secret_encrypted = 'secret', secret_key_version = 1
        WHERE id = 'factor-boss'`
    ).run();
    setSecurity({ [KINDS]: ['hardware', 'totp'] });
    verify(operator);
    expect((await operate(operator)).json.required_level).toBe('L3');
    setSecurity({ [KINDS]: ['hardware'] });
    const refusal = await operate(operator);
    expect(refusal.json).toMatchObject({ error: 'step_up_required', required_level: 'L3' });
    const levels = await call(operator, 'GET', `${ME}/requirements`);
    expect(levels.json.operations['client.trust.activate'].level).toBe('L3');

    const request = await file(operator, refusal.json.step_up_id);
    expect(request.status).toBe(201);
    expect(request.json).toMatchObject({ status: 'pending', approver_count: 0 });
    const id = String(request.json.approval_request_id);
    expect(notices().map((row) => [row.admin_user_id, row.message_key])).toEqual([
      ['boss', 'step_up_approval_requested'],
    ]);
    expect(audits.at(-1)?.metadata).toMatchObject({ approver_count: 0, awaiting_factor_count: 1 });

    verify(boss);
    const refused = await decide(boss, id);
    expect(refused.status).toBe(403);
    expect(refused.json).toMatchObject({
      error: 'step_up_approver_not_eligible',
      reason: 'second_factor',
    });
    expect(rowOf(id).status).toBe('pending');
    expect((await redeem(operator, refusal.json.step_up_id)).json.error).toBe(
      'step_up_approval_required'
    );
    expect(performed).toBe(0);
    expect(actions()).not.toContain('admin.step_up.approval_fallback');

    // Once they have an allowed one, the same request goes on.
    setSecurity({ [KINDS]: ['hardware', 'totp'] });
    expect((await decide(boss, id)).status).toBe(200);
  });

  it('tells those who can approve before those who cannot yet', async () => {
    for (let index = 0; index < 50; index += 1) {
      person(`able-${String(index).padStart(2, '0')}`, ['role_ar_tenant_admin']);
    }
    person('a-bare', ['role_ar_tenant_admin'], { factor: false });
    await filed();
    const told = notices().map((row) => String(row.admin_user_id));
    expect(told).toHaveLength(50);
    expect(told).not.toContain('a-bare');
  });
});

describe('an operation on another tenant than the request’s', () => {
  const there = { change: 1, tenant: OTHER };

  /** Filed from this tenant's context, decided in the target tenant's. */
  async function run(end: 'spend' | 'withdraw') {
    const chief = person('chief', ['role_ar_tenant_admin'], { tenant: OTHER });
    const { id, stepUpId } = await filed(there);
    expect(rowOf(id).tenant_id).toBe(OTHER);
    verify(chief);
    expect((await decide(chief, id, 'approve', {}, OTHER)).status).toBe(200);
    if (end === 'withdraw') {
      expect((await withdraw(operator, id)).status).toBe(200);
      return;
    }
    const receipt = await redeem(operator, stepUpId);
    expect(receipt.status).toBe(200);
    expect((await operate(operator, there, receipt.json.step_up_receipt)).status).toBe(200);
  }

  it.each([
    ['spend', 'admin.step_up.approval_redeemed'],
    ['withdraw', 'admin.step_up.approval_cancelled'],
  ] as const)('keeps every record in the target tenant (%s)', async (end, last) => {
    await run(end);
    expect(actions().includes('admin.step_up.approval_cancel_started')).toBe(end === 'withdraw');
    expect(actions()).toEqual(
      expect.arrayContaining([
        'admin.step_up.approval_request_started',
        'admin.step_up.approval_requested',
        'admin.step_up.approval_approve_started',
        'admin.step_up.approval_approved',
        last,
      ])
    );
    expect(audits.map((row) => [row.action, row.tenant_id])).toEqual(
      audits.map((row) => [row.action, OTHER])
    );
    const metadata = (action: string) => audits.find((row) => row.action === action)?.metadata;
    for (const action of ['admin.step_up.approval_requested', last]) {
      expect(metadata(action)).toMatchObject({
        target_tenant_id: OTHER,
        request_tenant_id: TENANT,
      });
    }
    expect(metadata('admin.step_up.approval_approved')).toMatchObject({ target_tenant_id: OTHER });
    expect(metadata('admin.step_up.approval_approved')).not.toHaveProperty('request_tenant_id');
  });
});

describe('behind an ingress that serves part of the Admin API (AWS)', () => {
  beforeEach(() => {
    env.ADMIN_API_SURFACE = { exact: [], patterns: [] };
  });

  it('decides and cancels requests of two-person approval only', async () => {
    const { id } = await filed();
    const manager = person('manager', ['role_ar_tenant_admin']);
    db.prepare(
      `UPDATE approval_requests SET request_surface = 'support_ops' WHERE public_request_id = ?`
    ).run(id);
    const before = rowOf(id);
    const recorded = audits.length;
    verify(manager);
    const step = `/api/admin/approvals/${id}/steps/${String(stepOf(id).id)}`;
    for (const path of [`${step}/approve`, `${step}/deny`, `/api/admin/approvals/${id}/cancel`]) {
      const refused = await call(manager, 'POST', path, {});
      expect([path, refused.status, refused.json.error]).toEqual([
        path,
        409,
        'approval_surface_unavailable',
      ]);
    }
    expect(rowOf(id)).toEqual(before);
    expect(db.prepare('SELECT COUNT(*) AS n FROM elevation_grants').get()).toEqual({ n: 0 });
    expect(audits).toHaveLength(recorded);
    // Reading it stays possible, and so does the decision where the whole API is served.
    expect((await detail(manager, id)).status).toBe(200);
    delete env.ADMIN_API_SURFACE;
    expect((await call(manager, 'POST', `${step}/deny`, {})).json.error).not.toBe(
      'approval_surface_unavailable'
    );
  });

  it('still approves and closes those', async () => {
    await approved({ change: 1 });
    const { id } = await filed({ change: 2 });
    const closed = await call(boss, 'POST', `/api/admin/approvals/${id}/cancel`, {});
    expect(closed.json.status).toBe('cancelled');
  });
});

describe('allowing another kind of second factor without having one', () => {
  const RAISED = {
    'security.admin_step_up_overrides': { 'admin_step_up.policy.relax': 'L3' },
  };
  const allowTotp = () => call(operator, 'POST', '/allow-totp', {});
  const PASSKEY_ONLY = 'admin.second_factor_policy.widened_without_second_factor';

  beforeEach(() => {
    db.exec(`DELETE FROM admin_credentials WHERE id = 'factor-operator'`);
    db.prepare('UPDATE admin_sessions SET passkey_verified_at = ? WHERE id = ?').run(
      Date.now(),
      operator.sessionId
    );
  });

  it('needs the other admin where the tenant raised it to L3', async () => {
    setSecurity(RAISED);
    const refused = await allowTotp();
    expect(refused.status).toBe(403);
    expect(refused.json).toMatchObject({
      error: 'step_up_required',
      required_level: 'L3',
      missing: ['second_factor'],
    });
    // Nor can they ask for the approval: L3 includes their own second factor.
    expect((await file(operator, refused.json.step_up_id)).json).toMatchObject({
      error: 'step_up_evidence_required',
      missing: ['second_factor'],
    });
    expect(actions()).not.toContain(PASSKEY_ONLY);
  });

  it.each([
    ['nobody can approve', RAISED, `UPDATE admin_users SET status = 'suspended' WHERE id = 'boss'`],
    [
      'L3 leaves the operator out',
      { ...RAISED, 'security.admin_step_up_l3_applies_to_roles': ['tenant_admin'] },
      '',
    ],
    ['the tenant uses no L3', { 'security.admin_step_up_overrides': {} }, ''],
  ])('goes ahead on a fresh passkey when %s', async (_name, settings, sql) => {
    // With the approver gone the operator is the tenant's highest, so L3 has to include that rank.
    setSecurity({ 'security.admin_step_up_l3_include_top_rank': true, ...settings });
    if (sql) db.exec(sql);
    expect((await allowTotp()).json).toEqual({ saved: true });
    expect(actions()).toEqual([PASSKEY_ONLY]);
  });

  it('is refused when the approvers cannot be read', async () => {
    setSecurity(RAISED);
    hooks.beforeQuery = {
      match: /admin_effective_role_assignments[\s\S]*LIMIT/,
      run: async () => {
        throw new Error('database down');
      },
    };
    const refused = await allowTotp();
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('step_up_unavailable');
    expect(actions()).toEqual([]);
  });
});

describe('relaxing the step-up policy', () => {
  const OVERRIDES = 'security.admin_step_up_overrides';
  const RANK = 'security.admin_step_up_l3_approver_rank';
  const change = (who: Person, body: Json, receipt?: string) =>
    call(who, 'POST', '/policy', body, receipt ? { [RECEIPT]: receipt } : {});
  /** The last L3 lowered to L2, or removed. */
  const L3_OFF: Json = { [OVERRIDES]: { 'client.trust.activate': 'L2' } };

  it.each([
    ['lowering the last L3', {}, L3_OFF],
    ['removing the last L3', {}, { [OVERRIDES]: {} }],
    [
      'lowering one L3 of two',
      { [OVERRIDES]: { 'client.trust.activate': 'L3', 'tenant.delete': 'L3' } },
      { [OVERRIDES]: { 'client.trust.activate': 'L3' } },
    ],
    ['narrowing who may approve', { [RANK]: 'peers_allowed' }, { [RANK]: 'higher_only' }],
    ['leaving a role out', {}, { 'security.admin_step_up_l3_applies_to_roles': ['tenant_admin'] }],
    ['keeping an approval longer', {}, { 'security.admin_step_up_l3_request_ttl_seconds': 7200 }],
  ])('needs another admin while the tenant uses L3: %s', async (_name, settings, body) => {
    setSecurity(settings);
    const before = JSON.stringify(security);
    verify(operator);
    const refused = await change(operator, body);
    expect(refused.status).toBe(403);
    expect(refused.json).toMatchObject({
      error: 'step_up_required',
      required_level: 'L3',
      approval: { status: 'none' },
    });
    // One’s own two factors are not enough.
    expect((await redeem(operator, refused.json.step_up_id)).json.error).toBe(
      'step_up_approval_required'
    );
    expect(JSON.stringify(security)).toBe(before);

    const request = await file(operator, refused.json.step_up_id);
    expect(request.json).toMatchObject({ operation: 'admin_step_up.policy.relax' });
    verify(boss);
    expect((await decide(boss, request.json.approval_request_id)).status).toBe(200);
    const receipt = await redeem(operator, refused.json.step_up_id);
    expect(receipt.json).toMatchObject({ level: 'L3' });
    expect((await change(operator, body, receipt.json.step_up_receipt)).json).toEqual({
      saved: true,
    });
    expect(security).toMatchObject(body);
  });

  it('needs L2 where the tenant uses no L3', async () => {
    setSecurity({ [OVERRIDES]: { 'sessions.revoke_all': 'L2' } });
    verify(operator);
    for (const body of [{ [OVERRIDES]: {} }, { [RANK]: 'peers_allowed' }]) {
      const refused = await change(operator, body);
      expect(refused.json).toMatchObject({ error: 'step_up_required', required_level: 'L2' });
      expect(refused.json).not.toHaveProperty('approval');
      const receipt = await redeem(operator, refused.json.step_up_id);
      expect(receipt.json).toMatchObject({ level: 'L2' });
      expect((await change(operator, body, receipt.json.step_up_receipt)).json).toEqual({
        saved: true,
      });
    }
  });

  it('needs L2 again once L3 is off, and nothing to turn it on', async () => {
    setSecurity({ [OVERRIDES]: {} });
    expect((await change(operator, { [OVERRIDES]: { 'tenant.delete': 'L3' } })).json).toEqual({
      saved: true,
    });
    verify(operator);
    expect((await change(operator, { [OVERRIDES]: {} })).json).toMatchObject({
      required_level: 'L3',
    });
    security = { ...security, [OVERRIDES]: {} };
    expect((await change(operator, { [RANK]: 'peers_allowed' })).json).toMatchObject({
      required_level: 'L2',
    });
  });

  it('follows the other L3 rules: the highest rank left out, and nobody to approve', async () => {
    verify(boss);
    expect((await change(boss, L3_OFF)).json).toMatchObject({ required_level: 'L2' });

    setSecurity({ 'security.admin_step_up_l3_include_top_rank': true });
    db.exec(`UPDATE admin_users SET status = 'suspended' WHERE id = 'boss'`);
    verify(operator);
    const refused = await change(operator, L3_OFF);
    expect(refused.json).toMatchObject({ required_level: 'L2' });
    const receipt = await redeem(operator, refused.json.step_up_id);
    expect((await change(operator, L3_OFF, receipt.json.step_up_receipt)).status).toBe(200);
    expect(notices('step_up_approval_fallback')).toHaveLength(1);
  });

  it('changes nothing while the settings the gate reads do not have the L3 yet', async () => {
    saved = security;
    security = {};
    verify(operator);
    const refused = await change(operator, L3_OFF);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('step_up_unavailable');
    expect(security).toEqual({});
  });

  const TOP = 'security.admin_step_up_l3_include_top_rank';
  const L3 = { 'client.trust.activate': 'L3' };

  it('does not go by a copy that still leaves the highest rank out', async () => {
    // Both have the L3; only the saved document already covers the tenant's highest rank.
    setSecurity({});
    saved = { ...security, [TOP]: true };
    const [copy, document] = [JSON.stringify(security), JSON.stringify(saved)];
    verify(boss);
    const refused = await change(boss, { [OVERRIDES]: {} });
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('step_up_unavailable');
    expect([JSON.stringify(security), JSON.stringify(saved)]).toEqual([copy, document]);
    expect(challenges.size).toBe(0);

    // Once the copy has caught up the ordinary gate decides, with that rank covered.
    person('peer', ['role_ar_tenant_admin']);
    setSecurity({ [TOP]: true, 'security.admin_step_up_l3_approver_rank': 'peers_allowed' });
    saved = null;
    expect((await change(boss, { [OVERRIDES]: {} })).json).toMatchObject({
      error: 'step_up_required',
      required_level: 'L3',
    });
  });

  it.each<[string, unknown, unknown]>([
    [OVERRIDES, { ...L3, 'sessions.revoke_all': 'L2' }, L3],
    [OVERRIDES, L3, { ...L3, 'sessions.revoke_all': 'L2' }],
    [KINDS, ['hardware'], ['hardware', 'totp']],
    ['security.admin_step_up_l3_applies_to_roles', ['*'], ['tenant_admin']],
    [TOP, false, true],
    [RANK, 'higher_only', 'peers_allowed'],
    ['security.admin_step_up_l3_approver_scope', 'tenant', 'operator_groups'],
    ['security.admin_step_up_l3_approval_use_window_seconds', 600, 900],
  ])('changes nothing while the copy differs in %s (%j, %j)', async (key, now, copy) => {
    setSecurity({ [key]: now });
    saved = security;
    setSecurity({ [key]: copy });
    const before = JSON.stringify(security);
    verify(operator);
    const refused = await change(operator, L3_OFF);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('step_up_unavailable');
    expect(JSON.stringify(security)).toBe(before);
  });

  it('changes nothing while the gate would read enforcement as switched off', async () => {
    // Only the platform (here its environment variable) can switch it off.
    env.ADMIN_STEP_UP_ENFORCED = 'false';
    verify(operator);
    expect((await change(operator, L3_OFF)).status).toBe(503);
  });

  it('takes a copy that is only written differently as the same', async () => {
    setSecurity({ [OVERRIDES]: { ...L3, 'tenant.delete': 'L2' }, [KINDS]: ['totp', 'hardware'] });
    saved = security;
    setSecurity({ [TOP]: false, [KINDS]: ['hardware', 'totp'] });
    verify(operator);
    expect((await change(operator, L3_OFF)).json).toMatchObject({
      error: 'step_up_required',
      required_level: 'L3',
    });
  });

  it('changes nothing when the copy cannot be read', async () => {
    env.SETTINGS = {
      get: async (key: string) => (key.endsWith(':security') ? 'not json' : null),
    };
    const before = JSON.stringify(security);
    verify(operator);
    const refused = await change(operator, L3_OFF);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('step_up_unavailable');
    expect(JSON.stringify(security)).toBe(before);
  });

  it('lets nobody without a second factor widen the allowed kinds alone', async () => {
    db.exec(`DELETE FROM admin_credentials WHERE id = 'factor-operator'`);
    db.prepare('UPDATE admin_sessions SET passkey_verified_at = ? WHERE id = ?').run(
      Date.now(),
      operator.sessionId
    );
    expect((await call(operator, 'POST', '/allow-totp', {})).json).toMatchObject({
      error: 'step_up_required',
      required_level: 'L3',
      missing: ['second_factor'],
    });
  });
});

describe('the other approval paths', () => {
  it('refuse the surface: reminders, artifacts, the guide, tokens', async () => {
    const { id } = await filed();
    verify(boss);
    const step = `/api/admin/approvals/${id}/steps/${String(stepOf(id).id)}`;
    for (const [method, path, body] of [
      ['POST', `${step}/remind`, {}],
      ['POST', `${step}/resend`, {}],
      ['POST', `${step}/artifacts`, {}],
      ['GET', `${step}/guide`, undefined],
      ['POST', `/api/admin/approvals/${id}/grants/any/subject-token`, { client_id: 'client-1' }],
    ] as const) {
      const refused = await call(boss, method, path, body);
      expect([path, refused.status, refused.json.error]).toEqual([
        path,
        409,
        'approval_surface_reserved',
      ]);
    }
    expect(
      (await call(boss, 'POST', `/api/admin/approvals/${id}/grants/any/revoke`, {})).status
    ).toBe(404);
  });

  it('refuse to create or preview a request of the surface', async () => {
    const body = {
      target_subject_type: 'tenant_resource',
      target_subject_id: TENANT,
      request_surface: 'admin_step_up',
      requested_action: 'client.trust.activate',
      resource_class: 'admin_step_up_operation',
      reason_code: 'x',
      policy_preset: 'support_case_default',
      approvals: [{ step_key: 'second_admin', side: 'admin_operator', subject_type: 'admin_user' }],
    };
    for (const path of ['/api/admin/approvals', '/api/admin/approvals/preview']) {
      const refused = await call(boss, 'POST', path, body);
      expect([path, refused.status, refused.json.error]).toEqual([
        path,
        409,
        'approval_surface_reserved',
      ]);
    }
    expect(db.prepare('SELECT COUNT(*) AS n FROM approval_requests').get()).toEqual({ n: 0 });
  });

  it('refuse at the shared functions too: artifact, decision, grant', async () => {
    const { id } = await filed();
    const request = { ...rowOf(id), scope_json: JSON.parse(rowOf(id).scope_json) } as never;
    const approval = stepOf(id) as never;
    const c = { env } as never;
    await expect(
      issueApprovalCompletionArtifact(c, { request, approval, method: 'email_otp' })
    ).rejects.toThrow('approval_surface_reserved');
    await expect(
      applyApprovalDecisionForRequest(
        c,
        {
          adapter: env.DB_ADMIN as DatabaseAdapter,
          approvalRepo: { listApprovalsForRequest: async () => [approval] },
        } as never,
        {
          request,
          approval,
          nextStatus: 'approved',
          actorSubjectType: 'admin_user',
          actorSubjectId: 'boss',
        }
      )
    ).rejects.toMatchObject({ code: 'approval_surface_reserved' });
    await expect(
      syncElevationGrantsForRequest(
        {} as never,
        { ...(request as Json), status: 'approved' } as never,
        []
      )
    ).resolves.toEqual([]);
    expect(rowOf(id).status).toBe('pending');
  });

  it('open nothing for an artifact that names such a request', async () => {
    const { id } = await filed();
    const row = rowOf(id);
    await challengeStore.storeChallengeRpc({
      id: 'apc_forged',
      type: 'approval_completion',
      tenantId: TENANT,
      ttl: 600,
      metadata: {
        tenant_id: TENANT,
        request_id: id,
        approval_id: stepOf(id).id,
        step_key: 'second_admin',
        request_surface: 'admin_step_up',
        method: 'portal_confirm',
        requester_subject_id: row.requester_subject_id,
      },
    });
    const shown = await call(boss, 'GET', '/api/approval-artifacts/apc_forged');
    expect(shown.status).toBeGreaterThanOrEqual(400);
    const completed = await call(boss, 'POST', '/api/approval-artifacts/apc_forged/complete', {
      decision: 'approved',
    });
    expect(completed.status).toBeGreaterThanOrEqual(400);
    expect(rowOf(id).status).toBe('pending');
  });

  it('list the surface by itself', async () => {
    const { id } = await filed();
    const list = await call(boss, 'GET', '/api/admin/approvals?request_surface=admin_step_up');
    expect(list.json.items.map((item: Json) => item.public_request_id)).toEqual([id]);
    const other = await call(boss, 'GET', '/api/admin/approvals?request_surface=support_ops');
    expect(other.json.items).toEqual([]);
  });

  it('say in the list where each approval stands, and nothing else of the step-up', async () => {
    const used = await approved({ change: 1 });
    expect((await redeem(operator, used.stepUpId)).status).toBe(200);
    const usable = await approved({ change: 2 });
    const open = await filed({ change: 3 });
    const list = async (): Promise<Json> => {
      const { items } = (await call(boss, 'GET', '/api/admin/approvals')).json;
      return Object.fromEntries(items.map((item: Json) => [item.public_request_id, item.step_up]));
    };
    const until = START + 15 * MINUTE;
    expect(await list()).toEqual({
      [used.id]: { status: 'used', use_before: until },
      [usable.id]: { status: 'approved', use_before: until },
      [open.id]: { status: 'pending', use_before: null },
    });

    vi.setSystemTime(until);
    expect(await list()).toMatchObject({
      [used.id]: { status: 'used' },
      [usable.id]: { status: 'expired', use_before: until },
      [open.id]: { status: 'pending' },
    });
    vi.setSystemTime(START + HOUR);
    expect((await list())[open.id]).toEqual({ status: 'expired', use_before: null });
  });

  it('read the policy once for a list, and only for requests of the surface', async () => {
    const settings = env.SETTINGS as { get: (key: string) => Promise<string | null> };
    const get = vi.spyOn(settings, 'get');
    const list = () => call(boss, 'GET', '/api/admin/approvals');
    await list();
    const without = get.mock.calls.length;

    await filed({ change: 1 });
    await filed({ change: 2 });
    get.mockClear();
    expect((await list()).json.items).toHaveLength(2);
    const reads = get.mock.calls.filter(([key]) => key === `settings:tenant:${TENANT}:security`);
    expect(reads).toHaveLength(1);
    expect(without).toBe(0);

    // Without the use window the list still answers, and says nothing of where they stand.
    get.mockRejectedValue(new Error('settings down'));
    const answer = await list();
    expect(answer.status).toBe(200);
    expect(answer.json.items).toHaveLength(2);
    for (const item of answer.json.items) expect(item).not.toHaveProperty('step_up');
  });
});

describe('the requirements', () => {
  const levelFor = async (who: Person) =>
    (await call(who, 'GET', `${ME}/requirements`)).json.operations['client.trust.activate'].level;

  it('are this admin’s own', async () => {
    expect(await levelFor(operator)).toBe('L3');
    expect(await levelFor(boss)).toBe('L2');
  });

  it('fall back to the configured level when the approvers cannot be read', async () => {
    hooks.beforeQuery = {
      match: /admin_effective_role_assignments[\s\S]*LIMIT/,
      run: async () => {
        throw new Error('database down');
      },
    };
    expect(await levelFor(boss)).toBe('L3');
  });
});

describe('where records commit with the change (PostgreSQL)', () => {
  let failRecord: boolean;

  beforeEach(() => {
    failRecord = false;
    const inner = sqliteAdapter(db, hooks);
    env.ADMIN_SETTINGS_AUDIT_CO_COMMIT = 'enabled';
    env.DB_ADMIN = {
      ...inner,
      getType: () => 'postgres',
      async transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
        db.exec('BEGIN');
        try {
          const value = await fn(inner);
          db.exec('COMMIT');
          return value;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
    };
    vi.spyOn(AdminAuditLogRepository.prototype, 'prepareAuditLog').mockImplementation(
      async (row) => {
        if (failRecord) throw new Error('record not preparable');
        audits.push(row);
        return { id: 'audit', statements: [], confirm: async () => undefined };
      }
    );
    vi.spyOn(AdminAuditLogRepository.prototype, 'commitAuditLogWithReceipt').mockImplementation(
      async (row) => {
        if (failRecord) throw new Error('record not written');
        audits.push(row);
        return 'audit';
      }
    );
  });

  it('files, decides and spends each with its one record', async () => {
    const { stepUpId } = await approved();
    const receipt = await redeem(operator, stepUpId);
    expect((await operate(operator, { change: 1 }, receipt.json.step_up_receipt)).status).toBe(200);
    expect(actions()).toEqual([
      'admin.step_up.approval_requested',
      'admin.step_up.receipt_issued',
      'admin.step_up.approval_approved',
      'admin.step_up.approval_redeemed',
      'admin.step_up.receipt_issued',
      'admin.step_up.approval_used',
    ]);
  });

  it('commits each record in the target tenant of the operation', async () => {
    const chief = person('chief', ['role_ar_tenant_admin'], { tenant: OTHER });
    const { id, stepUpId } = await filed({ tenant: OTHER });
    verify(chief);
    expect((await decide(chief, id, 'approve', {}, OTHER)).status).toBe(200);
    expect((await redeem(operator, stepUpId)).status).toBe(200);
    expect(audits.map((row) => row.tenant_id)).toEqual(audits.map(() => OTHER));
    expect(audits).toHaveLength(5);
  });

  it('writes no record for a filing that lost', async () => {
    verify(operator);
    const refusal = await operate(operator);
    const adapter = env.DB_ADMIN as DatabaseAdapter;
    const { transaction } = adapter;
    adapter.transaction = async (fn) => {
      adapter.transaction = transaction;
      await file(operator, refusal.json.step_up_id);
      return transaction(fn);
    };
    expect((await file(operator, refusal.json.step_up_id)).status).toBe(200);
    expect(db.prepare('SELECT COUNT(*) AS n FROM approval_requests').get()).toEqual({ n: 1 });
    expect(notices()).toHaveLength(1);
    expect(actions()).toEqual(['admin.step_up.approval_requested']);
  });

  it('rolls a filing, a decision and a redemption back when its record fails', async () => {
    verify(operator);
    const refusal = await operate(operator);
    failRecord = true;
    expect((await file(operator, refusal.json.step_up_id)).status).toBe(503);
    expect(db.prepare('SELECT COUNT(*) AS n FROM approval_requests').get()).toEqual({ n: 0 });
    expect(notices()).toEqual([]);

    failRecord = false;
    const { id, stepUpId } = await filed();
    failRecord = true;
    expect((await decide(boss, id, 'deny')).status).toBe(503);
    expect(rowOf(id).status).toBe('pending');
    expect(notices('step_up_approval_requested')[0].resolved_at).toBeNull();
    expect(notices('step_up_approval_denied')).toEqual([]);

    failRecord = false;
    verify(boss);
    expect((await decide(boss, id)).status).toBe(200);
    failRecord = true;
    const refused = await redeem(operator, stepUpId);
    expect(refused.status).toBe(503);
    expect(refused.json.error).toBe('step_up_unavailable');
    expect(stepOf(id).used_at).toBeUndefined();
  });
});

describe('taking an approver away', () => {
  /** The tenant's administrator, whom L3 covers here, and the only other one who may approve. */
  let admin: Person;
  let approver: Person;
  const LEAD_PERMISSIONS = ['admin:approvals:read', 'admin:approvals:approve'];
  const ADMINS = '/api/admin/admins';
  const ROLES = '/api/admin/admin-roles';
  const GROUPS = '/api/admin/admin-groups';

  const withL3 = () => setSecurity({ 'security.admin_step_up_l3_include_top_rank': true });
  const withoutL3 = () => setSecurity({ 'security.admin_step_up_overrides': {} });

  /** Everything that decides who may approve. */
  const standing = () =>
    JSON.stringify(
      [
        'SELECT id, email, status, is_active FROM admin_users ORDER BY id',
        'SELECT id, admin_role_id, scope_type, expires_at FROM admin_role_assignments ORDER BY id',
        'SELECT id, permissions_json, hierarchy_level, inherits_from FROM admin_roles ORDER BY id',
        'SELECT id FROM admin_groups ORDER BY id',
        'SELECT id FROM admin_group_members ORDER BY id',
        'SELECT id, expires_at FROM admin_group_role_grants ORDER BY id',
      ].map((sql) => db.prepare(sql).all())
    );

  beforeEach(() => {
    db.prepare("DELETE FROM admin_users WHERE id = 'boss'").run();
    admin = person('admin', ['role_ar_tenant_admin']);
    // As high as the administrator by one role, and an approver by another, lower one.
    const { level } = db
      .prepare("SELECT hierarchy_level AS level FROM admin_roles WHERE id = 'role_ar_tenant_admin'")
      .get() as { level: number };
    insertRole(db, { id: 'role-chief', name: 'chief', permissions: [], hierarchy: level });
    approver = person('approver', ['role_ar_support', 'role-lead', 'role-chief']);
    insertRole(db, { id: 'role-parent', name: 'parent', permissions: [], hierarchy: 10 });
    const now = Date.now();
    db.prepare(
      `INSERT INTO admin_groups (id, tenant_id, group_key, display_name, created_at, updated_at)
       VALUES ('group-1', ?, 'leads', 'Leads', ?, ?)`
    ).run(TENANT, now, now);
    db.prepare(
      `INSERT INTO admin_group_members (id, tenant_id, admin_group_id, admin_user_id, created_at)
       VALUES ('member-1', ?, 'group-1', 'approver', ?)`
    ).run(TENANT, now);
    db.prepare(
      `INSERT INTO admin_group_role_grants (id, tenant_id, admin_group_id, admin_role_id, scope_id, created_at, updated_at)
       VALUES ('grant-1', ?, 'group-1', 'role-lead', ?, ?, ?)`
    ).run(TENANT, TENANT, now, now);
    verify(admin);
    withL3();
  });

  const person1 = { admin_email: 'approver@example.test', admin_id: 'approver' };
  const lead = { role: 'lead', role_id: 'role-lead' };
  const group = { admin_group: 'Leads', admin_group_id: 'group-1' };
  const soon = START + HOUR;
  const soonText = new Date(soon).toISOString();
  type Case = [name: string, method: string, path: string, body: Json | undefined, display: Json];

  const UNGATED: Case[] = [
    ['suspending them', 'POST', `${ADMINS}/approver/suspend`, undefined, person1],
    [
      'suspending them by an update',
      'PATCH',
      `${ADMINS}/approver`,
      { status: 'suspended' },
      person1,
    ],
    ['deleting them', 'DELETE', `${ADMINS}/approver`, undefined, person1],
    [
      'taking permissions out of their role',
      'PATCH',
      `${ROLES}/role-lead`,
      { permissions: ['admin:approvals:read'] },
      {
        ...lead,
        removes_permissions: 'admin:approvals:approve',
        permissions: 'admin:approvals:read',
        hierarchy_level: 40,
        inherits_from: '-',
      },
    ],
    [
      'lowering their role',
      'PATCH',
      `${ROLES}/role-lead`,
      { hierarchy_level: 5 },
      {
        ...lead,
        permissions: LEAD_PERMISSIONS.slice().sort().join(', '),
        hierarchy_level: 5,
        inherits_from: '-',
      },
    ],
    [
      'deleting a role',
      'DELETE',
      `${ROLES}/role-parent`,
      undefined,
      { role: 'parent', role_id: 'role-parent', deletes_role: true },
    ],
  ];
  const L2: Case[] = [
    [
      'removing their role',
      'DELETE',
      `${ADMINS}/approver/roles/role-lead`,
      undefined,
      { ...person1, ...lead },
    ],
    [
      'removing their assignment',
      'DELETE',
      `${ADMINS}/approver/role-assignments/approver-1`,
      undefined,
      { ...person1, ...lead, role_scope: 'tenant' },
    ],
    [
      'removing their assignment from the role',
      'DELETE',
      `${ROLES}/role-lead/assignments/approver-1`,
      undefined,
      { ...person1, ...lead, role_scope: 'tenant' },
    ],
    [
      'giving their role an end',
      'PATCH',
      `${ROLES}/role-lead/assignments/approver-1`,
      { expires_at: soon },
      { ...person1, ...lead, role_scope: 'tenant', role_expires_at: soonText },
    ],
    [
      'pointing their role at another parent',
      'PATCH',
      `${ROLES}/role-lead`,
      { inherits_from: 'role-parent' },
      {
        ...lead,
        permissions: LEAD_PERMISSIONS.slice().sort().join(', '),
        hierarchy_level: 40,
        inherits_from: 'role-parent',
      },
    ],
    [
      'removing them from the group',
      'DELETE',
      `${GROUPS}/group-1/members/approver`,
      undefined,
      { ...person1, ...group },
    ],
    [
      'removing the role from the group',
      'DELETE',
      `${GROUPS}/group-1/role-grants/grant-1`,
      undefined,
      { ...group, ...lead },
    ],
    [
      'giving the role of the group an end',
      'PATCH',
      `${GROUPS}/group-1/role-grants/grant-1`,
      { expires_at: soon },
      { ...group, ...lead, role_expires_at: soonText },
    ],
    [
      'deleting the group',
      'DELETE',
      `${GROUPS}/group-1`,
      undefined,
      { ...group, deletes_group: true },
    ],
    [
      'suspending them with an address change',
      'PATCH',
      `${ADMINS}/approver`,
      { email: 'new@example.test', status: 'suspended' },
      { ...person1, new_email: 'new@example.test', suspends_account: true },
    ],
  ];

  it.each([...UNGATED, ...L2])(
    '%s needs another admin while the tenant uses L3',
    async (_name, method, path, body, display) => {
      const before = standing();
      const refusal = await call(admin, method, path, body);
      expect(refusal.status).toBe(403);
      expect(refusal.json).toMatchObject({ error: 'step_up_required', required_level: 'L3' });
      // The operator's own checks are not enough.
      expect((await redeem(admin, refusal.json.step_up_id)).status).toBe(409);
      expect(standing()).toBe(before);

      const request = await file(admin, refusal.json.step_up_id);
      const id = String(request.json.approval_request_id);
      expect((await detail(approver, id)).json.step_up.display).toEqual(display);
      verify(approver);
      expect((await decide(approver, id)).status).toBe(200);
      const receipt = await redeem(admin, refusal.json.step_up_id);
      const done = await call(admin, method, path, body, {
        [RECEIPT]: receipt.json.step_up_receipt,
      });
      expect(done.status).toBe(200);
      expect(standing()).not.toBe(before);
      expect(actions()).toContain('admin.step_up.approval_used');
    }
  );

  it.each(UNGATED)('%s asks for nothing without L3', async (_name, method, path, body) => {
    withoutL3();
    db.prepare(
      'UPDATE admin_sessions SET passkey_verified_at = NULL, second_factor_id = NULL'
    ).run();
    const before = standing();
    expect((await call(admin, method, path, body)).status).toBe(200);
    expect(standing()).not.toBe(before);
  });

  it.each(L2)('%s asks for the operator only without L3', async (_name, method, path, body) => {
    withoutL3();
    const refusal = await call(admin, method, path, body);
    expect(refusal.status).toBe(403);
    expect(refusal.json).toMatchObject({ error: 'step_up_required', required_level: 'L2' });
    expect(refusal.json).not.toHaveProperty('approval');
    const receipt = await redeem(admin, refusal.json.step_up_id);
    const done = await call(admin, method, path, body, { [RECEIPT]: receipt.json.step_up_receipt });
    expect(done.status).toBe(200);
  });

  it('asks nothing for changes that take nothing away, nor for one’s own account', async () => {
    expect(
      (await call(admin, 'PATCH', `${ROLES}/role-lead`, { display_name: 'Lead' })).status
    ).toBe(200);
    expect((await call(admin, 'PATCH', `${ADMINS}/approver`, { name: 'New' })).status).toBe(200);
    // Another administrator stays, so the account may be suspended by its holder.
    person('second', ['role_ar_tenant_admin']);
    const own = await call(admin, 'PATCH', `${ADMINS}/admin`, { status: 'suspended' });
    expect(own.status).toBe(200);
  });

  it('leaves one’s own way out of a group at its ordinary level, unless that is L3', async () => {
    db.prepare(
      `INSERT INTO admin_group_members (id, tenant_id, admin_group_id, admin_user_id, created_at)
       VALUES ('member-2', ?, 'group-1', 'admin', ?)`
    ).run(TENANT, Date.now());
    const leave = (receipt?: string) =>
      call(
        admin,
        'DELETE',
        `${GROUPS}/group-1/members/admin`,
        undefined,
        receipt ? { [RECEIPT]: receipt } : {}
      );
    // Someone else’s membership is another matter.
    expect((await call(admin, 'DELETE', `${GROUPS}/group-1/members/approver`)).json).toMatchObject({
      required_level: 'L3',
    });

    setSecurity({
      'security.admin_step_up_l3_include_top_rank': true,
      'security.admin_step_up_overrides': { 'admin.role.revoke': 'L3' },
    });
    expect((await leave()).json).toMatchObject({ required_level: 'L3' });

    withL3();
    const refusal = await leave();
    expect(refusal.json).toMatchObject({ error: 'step_up_required', required_level: 'L2' });
    const receipt = await redeem(admin, refusal.json.step_up_id);
    expect((await leave(receipt.json.step_up_receipt)).status).toBe(200);
    expect(db.prepare("SELECT id FROM admin_group_members WHERE id = 'member-2'").get()).toBe(
      undefined
    );
  });

  it('covers an account that is only locked for now', async () => {
    db.prepare("UPDATE admin_users SET status = 'locked' WHERE id = 'approver'").run();
    person('second', ['role_ar_support', 'role-lead', 'role-chief']);
    const refusal = await call(admin, 'PATCH', `${ADMINS}/approver`, { status: 'suspended' });
    expect(refusal.json).toMatchObject({ required_level: 'L3' });
  });
});
