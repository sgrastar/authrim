/* eslint-disable @typescript-eslint/no-explicit-any, @typescript-eslint/no-unsafe-return, @typescript-eslint/no-unsafe-call, @typescript-eslint/no-unsafe-assignment, @typescript-eslint/no-unsafe-member-access, @typescript-eslint/no-unsafe-argument, @typescript-eslint/no-non-null-assertion */
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../../types/env';

const h = vi.hoisted(() => ({
  settings: null as Record<string, unknown> | null,
  store: null as any,
  storeCalls: [] as Array<[unknown, string, string]>,
  settingsCalls: [] as unknown[][],
}));

vi.mock('../../utils/tenant-settings', () => ({
  getTenantSettingsDocument: vi.fn(async (...args: unknown[]) => {
    h.settingsCalls.push(args);
    return h.settings;
  }),
}));
vi.mock('../../utils/challenge-sharding', () => ({
  getChallengeStoreByChallengeId: vi.fn(async (env: unknown, id: string, tenantId: string) => {
    h.storeCalls.push([env, id, tenantId]);
    return h.store;
  }),
}));

import {
  cancelStepUpAction,
  completeStepUpAction,
  consumeStepUpReceipt,
  createStepUpOperationHash,
  DEFAULT_STEP_UP_POLICY,
  generateStepUpActionId,
  generateStepUpReceiptId,
  generateStepUpTokenId,
  getStepUpActionStatus,
  issueStepUpToken,
  resendStepUpAction,
  resolveStepUpPolicy,
  startStepUpAction,
  StepUpFlowError,
  StepUpPolicyError,
} from '../step-up';

const NOW = 1_800_000_000_000;
const TENANT = 'tenant-a';
const BINDING = {
  tenantId: TENANT,
  actorId: 'actor-1',
  subjectId: 'subject-1',
  operationHash: 'hash-1',
};
const iso = (ms: number) => new Date(ms).toISOString();
const unix = (ms: number) => Math.floor(ms / 1000);

class FakeStore {
  readonly challenges = new Map<string, any>();
  readonly stored: any[] = [];
  readonly consumed: any[] = [];
  failConsume = false;

  async storeChallengeRpc(request: any) {
    this.stored.push(request);
    this.challenges.set(request.id, {
      ...request,
      createdAt: Date.now(),
      expiresAt: Date.now() + request.ttl * 1000,
      consumed: false,
    });
    return { success: true };
  }
  async getChallengeRpc(id: string) {
    // like the real store, an expired challenge is gone
    const challenge = this.challenges.get(id);
    return challenge && challenge.expiresAt > Date.now() ? challenge : null;
  }
  async consumeChallengeRpc(request: any) {
    this.consumed.push(request);
    if (this.failConsume) throw new Error('gone');
    this.challenges.get(request.id).consumed = true;
    return {};
  }
}

function makeKv() {
  const data = new Map<string, string>();
  const kv = {
    data,
    fail: false,
    get: vi.fn(async (key: string) => {
      if (kv.fail) throw new Error('kv');
      return data.get(key) ?? null;
    }),
    put: vi.fn(async (key: string, value: string) => {
      if (kv.fail) throw new Error('kv');
      data.set(key, value);
    }),
    delete: vi.fn(async (key: string) => {
      if (kv.fail) throw new Error('kv');
      data.delete(key);
    }),
  };
  return kv;
}

let seq = 0;
let kv: ReturnType<typeof makeKv>;
let env: Env;
const store = () => h.store as FakeStore;
/** The store can still hold an action whose own expiry has passed (eviction lags the ttl). */
const keepInStore = (id: string) => {
  store().challenges.get(id).expiresAt = Number.MAX_SAFE_INTEGER;
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(NOW);
  h.settings = null;
  h.store = new FakeStore();
  h.storeCalls = [];
  h.settingsCalls = [];
  kv = makeKv();
  env = { AUTHRIM_CONFIG: kv, SETTINGS: {} } as unknown as Env;
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

async function fail(promise: Promise<unknown>): Promise<StepUpFlowError> {
  try {
    await promise;
  } catch (error) {
    expect(error).toBeInstanceOf(StepUpFlowError);
    return error as StepUpFlowError;
  }
  throw new Error('expected rejection');
}

const issue = (over: Record<string, unknown> = {}) =>
  issueStepUpToken(env, { ...BINDING, ...over });
const start = (token: string, over: Record<string, unknown> = {}) =>
  startStepUpAction(env, { stepUpToken: token, tenantId: TENANT, ...over });
/** Issue a token and start an action; returns ids and the stored action challenge. */
async function begin(
  methods: { methods?: string[]; categories?: string[] } = { methods: ['portal_confirm'] },
  preferred?: Record<string, unknown>
) {
  // a distinct operation each time: the same binding would reuse the pending action
  const operationHash = `hash-${++seq}`;
  const req = await issue({ acceptableMethods: methods, operationHash });
  const res = await start(req.step_up_token, preferred ? { preferredMethod: preferred } : {});
  return {
    token: req.step_up_token,
    operationHash,
    res,
    id: res.action_id,
    challenge: store().challenges.get(res.action_id),
  };
}

describe('policy', () => {
  it('exposes the documented defaults', () => {
    expect(DEFAULT_STEP_UP_POLICY).toEqual({
      stepUpTokenTtlSeconds: 300,
      stepUpActionTtlSeconds: 600,
      stepUpReceiptTtlSeconds: 300,
      stepUpAttemptLimit: 5,
      stepUpResendCooldownSeconds: 60,
      stepUpMaxResends: 3,
    });
  });

  it('uses the defaults when no settings document exists and reads the step-up category', async () => {
    expect(await resolveStepUpPolicy(env as any, TENANT)).toEqual(DEFAULT_STEP_UP_POLICY);
    expect(h.settingsCalls[0]).toEqual([env, TENANT, 'step-up']);
  });

  it('reads snake_case keys, then camelCase, preferring snake_case', async () => {
    h.settings = {
      step_up_token_ttl_seconds: 11,
      stepUpTokenTtlSeconds: 99,
      stepUpActionTtlSeconds: 22,
      step_up_receipt_ttl_seconds: '33',
      step_up_attempt_limit: 4,
      stepUpResendCooldownSeconds: 5,
      step_up_max_resends: 2,
    };
    expect(await resolveStepUpPolicy(env as any, TENANT)).toEqual({
      stepUpTokenTtlSeconds: 11,
      stepUpActionTtlSeconds: 22,
      stepUpReceiptTtlSeconds: 33,
      stepUpAttemptLimit: 4,
      stepUpResendCooldownSeconds: 5,
      stepUpMaxResends: 2,
    });
  });

  it('treats null and empty values as unset', async () => {
    h.settings = { step_up_token_ttl_seconds: null, step_up_action_ttl_seconds: '' };
    const policy = await resolveStepUpPolicy(env, TENANT);
    expect(policy.stepUpTokenTtlSeconds).toBe(300);
    expect(policy.stepUpActionTtlSeconds).toBe(600);
  });

  it('caps every value at its maximum', async () => {
    h.settings = {
      step_up_token_ttl_seconds: 10 ** 9,
      step_up_action_ttl_seconds: 10 ** 9,
      step_up_receipt_ttl_seconds: 10 ** 9,
      step_up_attempt_limit: 10 ** 9,
      step_up_resend_cooldown_seconds: 10 ** 9,
      step_up_max_resends: 10 ** 9,
    };
    expect(await resolveStepUpPolicy(env as any, TENANT)).toEqual({
      stepUpTokenTtlSeconds: 86400,
      stepUpActionTtlSeconds: 86400,
      stepUpReceiptTtlSeconds: 86400,
      stepUpAttemptLimit: 20,
      stepUpResendCooldownSeconds: 3600,
      stepUpMaxResends: 20,
    });
    h.settings = { step_up_attempt_limit: 20, step_up_max_resends: 20 };
    const exact = await resolveStepUpPolicy(env, TENANT);
    expect([exact.stepUpAttemptLimit, exact.stepUpMaxResends]).toEqual([20, 20]);
  });

  it.each([
    ['step_up_token_ttl_seconds', 'stepUpTokenTtlSeconds'],
    ['step_up_action_ttl_seconds', 'stepUpActionTtlSeconds'],
    ['step_up_receipt_ttl_seconds', 'stepUpReceiptTtlSeconds'],
    ['step_up_attempt_limit', 'stepUpAttemptLimit'],
    ['step_up_resend_cooldown_seconds', 'stepUpResendCooldownSeconds'],
    ['step_up_max_resends', 'stepUpMaxResends'],
  ])('rejects invalid %s', async (key, field) => {
    for (const bad of [0, -1, 1.5, 'abc', NaN]) {
      h.settings = { [key]: bad };
      const error = await resolveStepUpPolicy(env as any, TENANT).catch((e) => e);
      expect(error).toBeInstanceOf(StepUpPolicyError);
      expect(error.message).toBe(`${field} must be a positive integer`);
      expect(error.name).toBe('StepUpPolicyError');
    }
  });
});

describe('ids and hashing', () => {
  it('generates prefixed compact ids', () => {
    expect(generateStepUpTokenId()).toMatch(/^stu_[0-9a-f]{32}$/);
    expect(generateStepUpActionId()).toMatch(/^sua_[0-9a-f]{32}$/);
    expect(generateStepUpReceiptId()).toMatch(/^sur_[0-9a-f]{32}$/);
  });

  it('hashes the JSON of an operation to base64url SHA-256', async () => {
    const { createHash } = await import('node:crypto');
    const op = { a: 1, b: ['x'] };
    expect(await createStepUpOperationHash(op)).toBe(
      createHash('sha256').update(JSON.stringify(op)).digest('base64url')
    );
  });
});

describe('issueStepUpToken', () => {
  it('stores the token challenge bound to the operation', async () => {
    const req = await issue();
    expect(req.step_up_token).toMatch(/^stu_[0-9a-f]{32}$/);
    expect(req).toEqual({
      step_up_token: req.step_up_token,
      expires_at: iso(NOW + 300_000),
      expires_at_unix: unix(NOW + 300_000),
      acceptable_methods: { methods: ['reauth', 'email_otp'] },
    });
    expect(h.storeCalls[0]).toEqual([env, req.step_up_token, TENANT]);
    expect(store().stored[0]).toEqual({
      id: req.step_up_token,
      tenantId: TENANT,
      type: 'step_up_token',
      userId: 'actor-1',
      challenge: req.step_up_token,
      ttl: 300,
      metadata: {
        version: 1,
        ...BINDING,
        acceptable_methods: { methods: ['reauth', 'email_otp'] },
        issued_at: NOW,
        expires_at: NOW + 300_000,
      },
    });
  });

  it('honours the policy ttl and an explicit ttl', async () => {
    h.settings = { step_up_token_ttl_seconds: 120 };
    expect((await issue()).expires_at_unix).toBe(unix(NOW + 120_000));
    expect((await issue({ ttlSeconds: 30 })).expires_at_unix).toBe(unix(NOW + 30_000));
    expect(store().stored[1].ttl).toBe(30);
  });

  it('rejects a non-positive or fractional ttl', async () => {
    for (const ttlSeconds of [0, -5, 1.5, NaN]) {
      const error = await issue({ ttlSeconds }).catch((e) => e);
      expect(error).toBeInstanceOf(StepUpPolicyError);
      expect(error.message).toBe('stepUpTokenTtlSeconds must be a positive integer');
    }
  });

  it('keeps the idempotency key only when present', async () => {
    await issue({ idempotencyKey: 'idem-1' });
    await issue({ idempotencyKey: '' });
    expect(store().stored[0].metadata.idempotencyKey).toBe('idem-1');
    expect('idempotencyKey' in store().stored[1].metadata).toBe(false);
  });

  it('normalizes acceptable methods to verified defaults when omitted or empty', async () => {
    const accepted = async (acceptableMethods: unknown) =>
      (await issue({ acceptableMethods })).acceptable_methods;
    expect(await accepted(undefined)).toEqual({ methods: ['reauth', 'email_otp'] });
    expect(await accepted({})).toEqual({ methods: ['reauth', 'email_otp'] });
    expect(await accepted({ methods: [], categories: [' ', 3] })).toEqual({
      methods: ['reauth', 'email_otp'],
    });
    expect(await accepted({ methods: [' email_otp ', 'email_otp', 'sms_otp', 7] })).toEqual({
      methods: ['email_otp', 'sms_otp'],
    });
    expect(await accepted({ categories: ['otp', ' otp'] })).toEqual({ categories: ['otp'] });
    expect(await accepted({ categories: ['otp'], methods: ['passkey'] })).toEqual({
      categories: ['otp'],
      methods: ['passkey'],
    });
    expect(await accepted({ methods: 'email_otp' })).toEqual({
      methods: ['reauth', 'email_otp'],
    });
  });
});

describe('startStepUpAction', () => {
  it.each([
    '',
    'stu_short',
    'sua_0123456789abcdef0123',
    'stu_0123456789abcdef!',
    'xstu_0123456789abcdef01',
  ])('rejects the malformed token %j', async (token) => {
    const error = await fail(start(token));
    expect(error).toMatchObject({
      error: 'invalid_request',
      message: 'step_up_token is malformed',
      httpStatus: 400,
    });
  });

  it('accepts a token of exactly 16 characters after the prefix', async () => {
    const error = await fail(start('stu_0123456789abcdef'));
    expect(error.message).toBe('Step-up token is invalid or expired');
  });

  const invalidToken = {
    error: 'step_up_required',
    message: 'Step-up token is invalid or expired',
    httpStatus: 403,
    detailCode: 'step_up_required',
  };

  it('refuses unknown, consumed, mistyped, malformed and expired tokens', async () => {
    expect(await fail(start('stu_0123456789abcdef0123'))).toMatchObject(invalidToken);

    const a = (await issue()).step_up_token;
    store().challenges.get(a).consumed = true;
    expect(await fail(start(a))).toMatchObject(invalidToken);

    const b = (await issue()).step_up_token;
    store().challenges.get(b).type = 'other';
    expect(await fail(start(b))).toMatchObject(invalidToken);

    const c = (await issue()).step_up_token;
    vi.setSystemTime(NOW + 300_000 - 1);
    await expect(start(c)).resolves.toBeDefined();
    vi.setSystemTime(NOW + 300_000);
    expect(await fail(start(c))).toMatchObject(invalidToken);
  });

  it.each([
    ['version', 2],
    ['tenantId', 5],
    ['actorId', null],
    ['subjectId', 1],
    ['operationHash', {}],
    ['expires_at', '123'],
  ])('refuses a token whose %s is malformed', async (field, value) => {
    const token = (await issue()).step_up_token;
    store().challenges.get(token).metadata[field] = value;
    expect(await fail(start(token))).toMatchObject(invalidToken);
    store().challenges.get(token).metadata = undefined;
    expect(await fail(start(token))).toMatchObject(invalidToken);
  });

  it('starts a portal_confirm action and records it', async () => {
    const { res, id, challenge, token, operationHash } = await begin();
    expect(id).toMatch(/^sua_[0-9a-f]{32}$/);
    expect(res).toEqual({
      action_id: id,
      status: {
        action_id: id,
        status: 'pending',
        method: 'portal_confirm',
        category: 'confirmation',
        preferred_method: { category: 'confirmation', method: 'portal_confirm' },
        updated_at: iso(NOW),
        updated_at_unix: unix(NOW),
        expires_at: iso(NOW + 300_000),
        expires_at_unix: unix(NOW + 300_000),
        attempts_remaining: 5,
        max_attempts: 5,
        resends_remaining: 3,
      },
      next_action: {
        type: 'confirmation',
        method: 'portal_confirm',
        category: 'confirmation',
        action_id: id,
        expires_at: iso(NOW + 300_000),
        expires_at_unix: unix(NOW + 300_000),
        payload: { resend_supported: false, confirm_required: true },
      },
    });
    expect(challenge).toMatchObject({
      id,
      tenantId: TENANT,
      type: 'step_up_action',
      userId: 'actor-1',
      ttl: 300,
      metadata: {
        version: 1,
        ...BINDING,
        operationHash,
        step_up_token: token,
        action_id: id,
        method: 'portal_confirm',
        category: 'confirmation',
        status: 'pending',
        attempt_limit: 5,
        attempts_used: 0,
        resend_count: 0,
        max_resends: 3,
        resend_cooldown_seconds: 60,
        created_at: NOW,
        updated_at: NOW,
        expires_at: NOW + 300_000,
      },
    });
    expect(challenge.challenge).toHaveLength(43);
    expect(h.storeCalls.some(([, sid, t]) => sid === id && t === TENANT)).toBe(true);
  });

  it('keeps the idempotency key on the action', async () => {
    const req = await issue({ idempotencyKey: 'idem' });
    const res = await start(req.step_up_token);
    expect(store().challenges.get(res.action_id).metadata.idempotencyKey).toBe('idem');
  });

  it('limits the action to the token lifetime and to the action ttl', async () => {
    h.settings = { step_up_action_ttl_seconds: 100 };
    const first = await begin();
    expect(first.challenge.metadata.expires_at).toBe(NOW + 100_000);
    h.settings = { step_up_action_ttl_seconds: 5000 };
    const second = await begin();
    expect(second.challenge.metadata.expires_at).toBe(NOW + 300_000);
    expect(second.challenge.ttl).toBe(300);
  });

  it('applies the attempt, resend and cooldown policy to the action', async () => {
    h.settings = {
      step_up_attempt_limit: 2,
      step_up_max_resends: 1,
      step_up_resend_cooldown_seconds: 9,
    };
    const { challenge, res } = await begin({ methods: ['email_otp'] });
    expect(challenge.metadata).toMatchObject({
      attempt_limit: 2,
      max_resends: 1,
      resend_cooldown_seconds: 9,
    });
    expect(res.status).toMatchObject({
      attempts_remaining: 2,
      max_attempts: 2,
      resends_remaining: 1,
    });
  });

  it('starts an OTP action with a six digit code', async () => {
    const { res, challenge } = await begin({ methods: ['email_otp'] });
    expect(challenge.challenge).toMatch(/^\d{6}$/);
    expect(res.next_action).toMatchObject({
      type: 'otp',
      method: 'email_otp',
      category: 'otp',
      payload: {
        resend_supported: true,
        delivery: 'out_of_band',
        input: { field: 'code', format: '6_digit_numeric' },
      },
    });
    expect(res.next_action!.payload).not.toHaveProperty('confirm_required');
  });

  it('reports reauth and passkey actions without resend', async () => {
    const reauth = await begin({ methods: ['reauth'] });
    expect(reauth.res.next_action).toMatchObject({
      type: 'reauth',
      category: 'reauth',
      payload: { resend_supported: false },
    });
    const passkey = await begin({ methods: ['passkey'] });
    expect(passkey.res.next_action).toMatchObject({ type: 'passkey', category: 'mfa' });
    expect(passkey.res.next_action!.payload).toEqual({ resend_supported: false });
  });

  it('picks the first allowed method when none is preferred', async () => {
    expect((await begin({ methods: ['sms_otp', 'email_otp'] })).res.status.method).toBe('sms_otp');
    expect((await begin({ categories: ['otp'] })).res.status.method).toBe('email_otp');
    expect((await begin({ categories: ['mfa'], methods: ['reauth'] })).res.status.method).toBe(
      'reauth'
    );
    expect((await begin({ methods: ['unknown_method'] })).res.status.method).toBe('reauth');
    expect((await begin({ categories: ['nothing'] })).res.status.method).toBe('reauth');
  });

  it('keeps the pending action pointer in KV and reuses a pending action', async () => {
    const first = await begin({ methods: ['email_otp'] });
    expect(kv.put).toHaveBeenCalledTimes(1);
    const [key, value, options] = kv.put.mock.calls[0] as unknown as [string, string, any];
    const raw = JSON.stringify([TENANT, 'actor-1', 'subject-1', first.operationHash, '']);
    const digest = createHash('sha256').update(raw).digest('base64url');
    expect(key).toBe(`step_up:pending:${TENANT}:${digest}`);
    expect(value).toBe(first.id);
    expect(options).toEqual({ expirationTtl: 300 });

    const again = await start(first.token, { preferredMethod: { method: 'sms_otp' } });
    expect(again.action_id).toBe(first.id);
    expect(again.status.method).toBe('email_otp');
    expect(store().stored.filter((s) => s.type === 'step_up_action')).toHaveLength(1);
  });

  it('floors the KV ttl at one minute and keeps the key a fixed length', async () => {
    h.settings = { step_up_action_ttl_seconds: 5 };
    await begin({ methods: ['email_otp'] });
    expect((kv.put.mock.calls[0] as any)[2]).toEqual({ expirationTtl: 60 });

    const req = await issue({
      tenantId: 't/1',
      operationHash: 'h'.repeat(300),
      idempotencyKey: 'k',
    });
    await start(req.step_up_token, { tenantId: 't/1' });
    const key = (kv.put.mock.calls[1] as any)[0] as string;
    expect(key.startsWith('step_up:pending:t_1:')).toBe(true);
    expect(key.split(':')[3]).toHaveLength(43);
    const longTenant = await issue({ tenantId: 'T'.repeat(200) });
    await start(longTenant.step_up_token, { tenantId: 'T'.repeat(200) });
    const longKey = (kv.put.mock.calls[2] as any)[0] as string;
    expect(longKey.split(':')[2]).toHaveLength(128);
  });

  it('includes the idempotency key in the pending pointer', async () => {
    const a = await issue({ idempotencyKey: 'one' });
    const b = await issue({ idempotencyKey: 'two' });
    const first = await start(a.step_up_token);
    const second = await start(b.step_up_token);
    expect(second.action_id).not.toBe(first.action_id);
  });

  it('never shares a pending pointer between bindings that differ only late in the tuple', async () => {
    // Long ids used to push operationHash/idempotencyKey past a truncated prefix of the key.
    const actor = 'a'.repeat(120);
    const subject = 's'.repeat(120);
    const keys = new Set<string>();
    const ids = new Set<string>();
    for (const over of [
      { operationHash: 'op-1' },
      { operationHash: 'op-2' },
      { operationHash: 'op-1', idempotencyKey: 'k1' },
      { operationHash: 'op-1', idempotencyKey: 'k2' },
    ]) {
      const req = await issue({ actorId: actor, subjectId: subject, ...over });
      const res = await start(req.step_up_token);
      ids.add(res.action_id);
    }
    for (const call of kv.put.mock.calls) keys.add((call as any)[0] as string);
    expect(ids.size).toBe(4);
    expect(keys.size).toBe(4);
  });

  it('keeps fields distinct even when a value contains the old delimiter', async () => {
    const a = await issue({ actorId: 'x:y', subjectId: 'z', operationHash: 'op-d' });
    const b = await issue({ actorId: 'x', subjectId: 'y:z', operationHash: 'op-d' });
    const first = await start(a.step_up_token);
    const second = await start(b.step_up_token);
    expect(second.action_id).not.toBe(first.action_id);
  });

  it('starts a new action once the pending one is finished or expired', async () => {
    const first = await begin();
    await completeStepUpAction(env, {
      actionId: first.id,
      tenantId: TENANT,
      method: 'portal_confirm',
      input: { confirmed: true },
    });
    // the pointer was cleared on completion, so the same token starts afresh
    const next = await start(first.token);
    expect(next.action_id).not.toBe(first.id);

    kv.data.set(
      [...kv.data.keys()][0] ?? 'x',
      first.id // a stale pointer to the completed action
    );
    const third = await start(first.token);
    expect(third.action_id).not.toBe(first.id);
  });

  it('works without a KV namespace and when KV fails', async () => {
    env = { SETTINGS: {} } as unknown as Env;
    expect((await begin()).res.status.status).toBe('pending');
    kv = makeKv();
    kv.fail = true;
    env = { AUTHRIM_CONFIG: kv, SETTINGS: {} } as unknown as Env;
    expect((await begin()).res.status.status).toBe('pending');
  });

  describe('preferred method', () => {
    const unavailable = {
      error: 'preferred_method_unavailable',
      message: 'Preferred step-up method is unavailable',
      httpStatus: 403,
      detailCode: 'preferred_method_unavailable',
    };

    it('selects by method or by category', async () => {
      const both = { methods: ['email_otp', 'sms_otp'] };
      expect((await begin(both, { method: 'sms_otp' })).res.status.method).toBe('sms_otp');
      expect(
        (await begin(both, { method: ' sms_otp ', category: ' otp ' })).res.status.method
      ).toBe('sms_otp');
      expect((await begin(both, { category: 'otp' })).res.status.method).toBe('email_otp');
      const viaCategory = await begin({ categories: ['otp'] }, { method: 'sms_otp' });
      expect(viaCategory.res.status.method).toBe('sms_otp');
    });

    it('requires a category or a method', async () => {
      const req = await issue();
      for (const preferredMethod of [{}, { category: '  ', method: ' ' }]) {
        expect(await fail(start(req.step_up_token, { preferredMethod }))).toMatchObject({
          error: 'invalid_request',
          message: 'preferred_method must include category or method',
          httpStatus: 400,
        });
      }
    });

    it('refuses contradictory, unknown and unaccepted choices, naming the requirement', async () => {
      const req = await issue({ acceptableMethods: { methods: ['email_otp'] } });
      const contradictory = await fail(
        start(req.step_up_token, { preferredMethod: { method: 'email_otp', category: 'mfa' } })
      );
      expect(contradictory).toMatchObject({
        error: 'invalid_request',
        message: 'preferred_method category and method are contradictory',
        httpStatus: 400,
      });
      expect(contradictory.stepUp).toBeUndefined();

      for (const preferredMethod of [
        { method: 'bogus' },
        { method: 'sms_otp' },
        { category: 'mfa' },
      ]) {
        const error = await fail(start(req.step_up_token, { preferredMethod }));
        expect(error).toMatchObject(unavailable);
        expect(error.stepUp).toEqual({
          step_up_token: req.step_up_token,
          expires_at: iso(NOW + 300_000),
          expires_at_unix: unix(NOW + 300_000),
          acceptable_methods: { methods: ['email_otp'] },
        });
      }
    });
  });
});

describe('getStepUpActionStatus', () => {
  it.each(['', 'sua_short', 'stu_0123456789abcdef0123', 'sua_0123456789abcdef!'])(
    'rejects the malformed action id %j',
    async (actionId) => {
      expect(await fail(getStepUpActionStatus(env, actionId, TENANT))).toMatchObject({
        error: 'invalid_request',
        message: 'action_id is malformed',
        httpStatus: 400,
      });
    }
  );

  it('reports an unknown action as 404', async () => {
    expect(
      await fail(getStepUpActionStatus(env, 'sua_0123456789abcdef0123', TENANT))
    ).toMatchObject({
      error: 'invalid_request',
      message: 'Step-up action was not found',
      httpStatus: 404,
    });
  });

  it('returns the pending status with the next action', async () => {
    const { id } = await begin({ methods: ['email_otp'] });
    const status = await getStepUpActionStatus(env, id, TENANT);
    expect(status.status.status).toBe('pending');
    expect(status.next_action?.method).toBe('email_otp');
    expect(h.storeCalls.at(-1)).toEqual([env, id, TENANT]);
  });

  it('expires a pending action at its expiry, persisting and clearing the pointer', async () => {
    const { id } = await begin();
    keepInStore(id);
    vi.setSystemTime(NOW + 300_000 - 1);
    expect((await getStepUpActionStatus(env, id, TENANT)).status.status).toBe('pending');
    vi.setSystemTime(NOW + 300_000);
    const expired = await getStepUpActionStatus(env, id, TENANT);
    expect(expired.status).toMatchObject({
      status: 'expired',
      updated_at: iso(NOW + 300_000),
      terminal_at: iso(NOW + 300_000),
      terminal_at_unix: unix(NOW + 300_000),
    });
    expect(expired).not.toHaveProperty('next_action');
    expect(store().challenges.get(id).metadata).toMatchObject({
      status: 'expired',
      terminal_at: NOW + 300_000,
    });
    expect(kv.delete).toHaveBeenCalledTimes(1);
  });

  it('reports an action the store already dropped as not found', async () => {
    const { id } = await begin();
    vi.setSystemTime(NOW + 300_000);
    expect(await fail(getStepUpActionStatus(env, id, TENANT))).toMatchObject({ httpStatus: 404 });
  });

  it('uses the supplied clock', async () => {
    const { id } = await begin();
    const status = await getStepUpActionStatus(env, id, TENANT, NOW + 400_000);
    expect(status.status.status).toBe('expired');
  });

  it('refuses stored actions with malformed metadata', async () => {
    const fields = [
      ['version', 2],
      ['action_id', 1],
      ['method', 1],
      ['category', 1],
      ['tenantId', 1],
      ['actorId', 1],
      ['subjectId', 1],
      ['operationHash', 1],
      ['expires_at', 'x'],
      ['attempt_limit', 'x'],
      ['attempts_used', 'x'],
      ['resend_count', 'x'],
      ['max_resends', 'x'],
      ['resend_cooldown_seconds', 'x'],
    ] as const;
    const { id } = await begin();
    const good = JSON.parse(JSON.stringify(store().challenges.get(id).metadata));
    for (const [field, value] of fields) {
      store().challenges.get(id).metadata = { ...good, [field]: value };
      expect(await fail(getStepUpActionStatus(env, id, TENANT))).toMatchObject({ httpStatus: 404 });
    }
    store().challenges.get(id).metadata = undefined;
    expect(await fail(getStepUpActionStatus(env, id, TENANT))).toMatchObject({ httpStatus: 404 });
    store().challenges.get(id).type = 'step_up_token';
    store().challenges.get(id).metadata = good;
    expect(await fail(getStepUpActionStatus(env, id, TENANT))).toMatchObject({ httpStatus: 404 });
  });

  it('fills in defaults for optional stored fields', async () => {
    const { id } = await begin();
    const challenge = store().challenges.get(id);
    challenge.createdAt = NOW - 5000;
    delete challenge.metadata.created_at;
    delete challenge.metadata.updated_at;
    delete challenge.metadata.status;
    delete challenge.metadata.step_up_token;
    const status = await getStepUpActionStatus(env, id, TENANT);
    expect(status.status).toMatchObject({
      status: 'pending',
      updated_at: iso(NOW - 5000),
      updated_at_unix: unix(NOW - 5000),
    });
  });

  it('floors attempts and resends remaining at zero', async () => {
    const { id } = await begin();
    const challenge = store().challenges.get(id);
    challenge.metadata.attempts_used = 9;
    challenge.metadata.resend_count = 9;
    const { status } = await getStepUpActionStatus(env, id, TENANT);
    expect(status).toMatchObject({ attempts_remaining: 0, resends_remaining: 0 });
  });

  it('uses the stored challenge value when expiring', async () => {
    const { id, challenge } = await begin({ methods: ['email_otp'] });
    keepInStore(id);
    const code = challenge.challenge;
    vi.setSystemTime(NOW + 300_000);
    await getStepUpActionStatus(env, id, TENANT);
    expect(store().challenges.get(id).challenge).toBe(code);
    expect(store().challenges.get(id).ttl).toBe(1);
  });
});

describe('completeStepUpAction', () => {
  const complete = (
    actionId: string,
    method: string,
    input: unknown,
    over: Record<string, unknown> = {}
  ) => completeStepUpAction(env, { actionId, tenantId: TENANT, method, input, ...over });

  it('rejects malformed and unknown actions', async () => {
    expect(await fail(complete('bad', 'portal_confirm', {}))).toMatchObject({
      message: 'action_id is malformed',
      httpStatus: 400,
    });
    expect(await fail(complete('sua_0123456789abcdef0123', 'portal_confirm', {}))).toMatchObject({
      error: 'invalid_request',
      message: 'Step-up action was not found',
      httpStatus: 404,
    });
  });

  it('completes a portal confirmation and issues a receipt', async () => {
    const { id, operationHash } = await begin();
    vi.setSystemTime(NOW + 1000);
    const res = await complete(id, 'portal_confirm', { confirmed: true });
    const receiptId = res.step_up_receipt!;
    expect(receiptId).toMatch(/^sur_[0-9a-f]{32}$/);
    expect(res).toEqual({
      action_id: id,
      status: expect.objectContaining({
        status: 'completed',
        updated_at: iso(NOW + 1000),
        terminal_at: iso(NOW + 1000),
        terminal_at_unix: unix(NOW + 1000),
      }),
      step_up_receipt: receiptId,
      step_up_receipt_expires_at: iso(NOW + 1000 + 300_000),
      step_up_receipt_expires_at_unix: unix(NOW + 1000 + 300_000),
    });
    expect(store().challenges.get(receiptId)).toMatchObject({
      id: receiptId,
      tenantId: TENANT,
      type: 'step_up_receipt',
      userId: 'actor-1',
      challenge: receiptId,
      ttl: 300,
      metadata: {
        version: 1,
        receipt_id: receiptId,
        action_id: id,
        method: 'portal_confirm',
        ...BINDING,
        operationHash,
        issued_at: NOW + 1000,
        expires_at: NOW + 1000 + 300_000,
      },
    });
    expect(store().challenges.get(id).metadata).toMatchObject({
      status: 'completed',
      receipt_id: receiptId,
      terminal_at: NOW + 1000,
    });
    expect(kv.delete).toHaveBeenCalledTimes(1);
  });

  it('uses the supplied clock and the receipt policy, and keeps the idempotency key', async () => {
    h.settings = { step_up_receipt_ttl_seconds: 77 };
    const req = await issue({
      idempotencyKey: 'idem',
      acceptableMethods: { methods: ['portal_confirm'] },
    });
    const { action_id } = await start(req.step_up_token);
    const res = await complete(
      action_id,
      'portal_confirm',
      { confirmed: true },
      { now: NOW + 2000 }
    );
    expect(res.step_up_receipt_expires_at_unix).toBe(unix(NOW + 2000 + 77_000));
    expect(store().challenges.get(res.step_up_receipt!).metadata.idempotencyKey).toBe('idem');
    expect(store().challenges.get(res.step_up_receipt!).ttl).toBe(77);
  });

  it('completes reauth only when a server-verified actor session is supplied', async () => {
    const req = await issue({ idempotencyKey: 'idem-reauth' });
    const { action_id } = await start(req.step_up_token);
    await expect(
      completeStepUpAction(env, {
        actionId: action_id,
        tenantId: TENANT,
        method: 'reauth',
        input: { confirmed: true },
      })
    ).rejects.toMatchObject({ httpStatus: 400 });

    const res = await completeStepUpAction(env, {
      actionId: action_id,
      tenantId: TENANT,
      method: 'reauth',
      input: {},
      verifiedSession: {
        actorId: 'actor-1',
        tenantId: TENANT,
        sessionId: 'sess-1',
        authenticatedAt: NOW,
      },
    });
    expect(res.status.status).toBe('completed');
    expect(res.step_up_receipt).toMatch(/^sur_/);
  });

  it('completes an OTP action only with the exact code', async () => {
    h.settings = { step_up_attempt_limit: 20 };
    const { id, challenge } = await begin({ methods: ['sms_otp'] });
    const code = challenge.challenge;
    for (const input of [
      { code: code === '000000' ? '111111' : '000000' },
      { code: Number(code) },
      {},
      null,
      'x',
      undefined,
    ]) {
      expect(await fail(complete(id, 'sms_otp', input))).toMatchObject({ httpStatus: 400 });
    }
    const ok = await complete(id, 'sms_otp', { code });
    expect(ok.status.status).toBe('completed');
  });

  it('counts failed attempts, then exhausts them', async () => {
    h.settings = { step_up_attempt_limit: 2 };
    const { id } = await begin();
    vi.setSystemTime(NOW + 10);
    const first = await fail(complete(id, 'portal_confirm', { confirmed: 'yes' }));
    expect(first).toMatchObject({
      error: 'invalid_step_up_input',
      message: 'Step-up input is invalid',
      httpStatus: 400,
      detailCode: 'invalid_step_up_input',
      inputState: { field: 'confirmed', attempts_remaining: 1, max_attempts: 2 },
    });
    expect(first.statusObject).toMatchObject({
      status: 'pending',
      attempts_remaining: 1,
      updated_at: iso(NOW + 10),
    });
    expect(kv.delete).not.toHaveBeenCalled();
    expect(store().challenges.get(id).metadata.attempts_used).toBe(1);

    const second = await fail(complete(id, 'portal_confirm', { confirmed: false }));
    expect(second).toMatchObject({
      error: 'step_up_attempts_exhausted',
      message: 'Step-up attempts have been exhausted',
      httpStatus: 409,
      detailCode: 'step_up_attempts_exhausted',
      inputState: { field: 'confirmed', attempts_remaining: 0 },
    });
    expect(second.statusObject).toMatchObject({ status: 'failed', terminal_at: iso(NOW + 10) });
    expect(kv.delete).toHaveBeenCalledTimes(1);
    expect(store().challenges.get(id).metadata).toMatchObject({
      status: 'failed',
      terminal_at: NOW + 10,
    });
    expect(await fail(complete(id, 'portal_confirm', { confirmed: true }))).toMatchObject({
      message: 'Step-up action is already terminal',
    });
  });

  it('names the code field for OTP failures', async () => {
    const { id } = await begin({ methods: ['email_otp'] });
    const error = await fail(complete(id, 'email_otp', { code: 'nope' }));
    expect(error.inputState?.field).toBe('code');
  });

  it('never completes reauth or passkey through the generic flow', async () => {
    for (const method of ['reauth', 'passkey']) {
      const { id } = await begin({ methods: [method] });
      expect(
        await fail(complete(id, method, { confirmed: true, verified: true, code: 'x' }))
      ).toMatchObject({ httpStatus: 400 });
    }
  });

  it('rejects a terminal action and a method mismatch', async () => {
    const { id } = await begin();
    const mismatch = await fail(complete(id, 'email_otp', { confirmed: true }));
    expect(mismatch).toMatchObject({
      error: 'invalid_step_up_input',
      message: 'Step-up completion method does not match the action',
      httpStatus: 409,
      detailCode: 'invalid_step_up_input',
      inputState: { field: 'method', attempts_remaining: 5, max_attempts: 5 },
    });
    expect(mismatch.statusObject?.status).toBe('pending');
    expect(store().challenges.get(id).metadata.attempts_used).toBe(0);

    await complete(id, 'portal_confirm', { confirmed: true });
    const terminal = await fail(complete(id, 'portal_confirm', { confirmed: true }));
    expect(terminal).toMatchObject({
      error: 'invalid_step_up_input',
      message: 'Step-up action is already terminal',
      httpStatus: 409,
      detailCode: 'invalid_step_up_input',
    });
    expect(terminal.statusObject?.status).toBe('completed');
    expect(terminal.inputState).toBeUndefined();
  });

  it('refuses to complete an expired action', async () => {
    const { id } = await begin();
    keepInStore(id);
    vi.setSystemTime(NOW + 300_000);
    expect(await fail(complete(id, 'portal_confirm', { confirmed: true }))).toMatchObject({
      message: 'Step-up action is already terminal',
    });
  });
});

describe('resendStepUpAction', () => {
  const resend = (actionId: string, over: Record<string, unknown> = {}) =>
    resendStepUpAction(env, { actionId, tenantId: TENANT, ...over });

  it('rejects malformed, unknown, terminal and non-resendable actions', async () => {
    expect(await fail(resend('bad'))).toMatchObject({
      message: 'action_id is malformed',
      httpStatus: 400,
    });
    expect(await fail(resend('sua_0123456789abcdef0123'))).toMatchObject({
      message: 'Step-up action was not found',
      httpStatus: 404,
    });
    const confirm = await begin();
    expect(await fail(resend(confirm.id))).toMatchObject({
      error: 'invalid_request',
      message: 'This step-up method does not support resend',
      httpStatus: 400,
    });
    const otp = await begin({ methods: ['email_otp'] });
    await cancelStepUpAction(env, otp.id, TENANT);
    expect(await fail(resend(otp.id))).toMatchObject({
      error: 'invalid_step_up_input',
      message: 'Step-up action is already terminal',
      httpStatus: 409,
      detailCode: 'invalid_step_up_input',
    });
  });

  it('issues a new code, counts the resend and starts the cooldown', async () => {
    const { id, challenge } = await begin({ methods: ['email_otp'] });
    vi.setSystemTime(NOW + 5000);
    const res = await resend(id);
    const stored = store().challenges.get(id);
    expect(stored.challenge).toMatch(/^\d{6}$/);
    expect(stored.metadata).toMatchObject({
      resend_count: 1,
      last_resend_at: NOW + 5000,
      updated_at: NOW + 5000,
    });
    expect(res.status).toMatchObject({
      status: 'pending',
      resends_remaining: 2,
      resend_available_at: iso(NOW + 5000 + 60_000),
      resend_available_at_unix: unix(NOW + 5000 + 60_000),
    });
    expect(res.next_action?.method).toBe('email_otp');
    expect(typeof challenge.challenge).toBe('string');
  });

  it('draws codes without modulo bias', async () => {
    const { id } = await begin({ methods: ['email_otp'] });
    const draws = [0xffffffff, 123_456_789];
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((array: Uint32Array) => {
      array[0] = draws.shift()!;
      return array;
    }) as any);
    await resend(id);
    expect(store().challenges.get(id).challenge).toBe('456789');
    expect(draws).toEqual([]);
  });

  it('pads codes to six digits', async () => {
    const { id } = await begin({ methods: ['email_otp'] });
    vi.spyOn(crypto, 'getRandomValues').mockImplementation(((array: Uint32Array) => {
      array[0] = 42;
      return array;
    }) as any);
    await resend(id);
    expect(store().challenges.get(id).challenge).toBe('000042');
  });

  it('enforces the cooldown with a retry-after hint', async () => {
    const { id } = await begin({ methods: ['email_otp'] });
    await resend(id);
    vi.setSystemTime(NOW + 59_500);
    const error = await fail(resend(id));
    expect(error).toMatchObject({
      error: 'resend_limit_exceeded',
      message: 'Step-up resend cooldown has not elapsed',
      httpStatus: 429,
      detailCode: 'resend_limit_exceeded',
      retryAfterSeconds: 1,
    });
    expect(error.inputState).toMatchObject({ retry_after_seconds: 1, attempts_remaining: 5 });
    expect(error.statusObject?.status).toBe('pending');

    vi.setSystemTime(NOW + 10_000);
    expect((await fail(resend(id))).retryAfterSeconds).toBe(50);
    vi.setSystemTime(NOW + 60_000);
    await expect(resend(id)).resolves.toBeDefined();
  });

  it('stops at the resend limit', async () => {
    h.settings = { step_up_max_resends: 1, step_up_resend_cooldown_seconds: 1 };
    const { id } = await begin({ methods: ['email_otp'] });
    await resend(id);
    vi.setSystemTime(NOW + 120_000);
    const error = await fail(resend(id, { now: NOW + 120_000 }));
    expect(error).toMatchObject({
      error: 'resend_limit_exceeded',
      message: 'Step-up resend limit has been exceeded',
      httpStatus: 429,
      detailCode: 'resend_limit_exceeded',
    });
    expect(error.inputState).toMatchObject({ attempts_remaining: 5, max_attempts: 5 });
    expect(error.retryAfterSeconds).toBeUndefined();
  });
});

describe('cancelStepUpAction', () => {
  it('validates the id and the action', async () => {
    expect(await fail(cancelStepUpAction(env, 'bad', TENANT))).toMatchObject({ httpStatus: 400 });
    expect(await fail(cancelStepUpAction(env, 'sua_0123456789abcdef0123', TENANT))).toMatchObject({
      message: 'Step-up action was not found',
      httpStatus: 404,
    });
  });

  it('cancels, stamps the terminal time and clears the pending pointer', async () => {
    const { id } = await begin({ methods: ['email_otp'] });
    const res = await cancelStepUpAction(env, id, TENANT, NOW + 700);
    expect(res.status).toMatchObject({
      status: 'canceled',
      updated_at: iso(NOW + 700),
      terminal_at: iso(NOW + 700),
    });
    expect(res).not.toHaveProperty('next_action');
    expect(store().challenges.get(id).metadata).toMatchObject({
      status: 'canceled',
      terminal_at: NOW + 700,
    });
    expect(kv.delete).toHaveBeenCalledTimes(1);
  });
});

describe('consumeStepUpReceipt', () => {
  async function receipt(over: Record<string, unknown> = {}) {
    const req = await issue({ acceptableMethods: { methods: ['portal_confirm'] }, ...over });
    const { action_id } = await start(req.step_up_token);
    const done = await completeStepUpAction(env, {
      actionId: action_id,
      tenantId: TENANT,
      method: 'portal_confirm',
      input: { confirmed: true },
    });
    return done.step_up_receipt!;
  }
  const consume = (id: string, over: Record<string, unknown> = {}) =>
    consumeStepUpReceipt(env, { ...BINDING, receipt: id, ...over });
  const required = {
    error: 'step_up_required',
    httpStatus: 403,
    detailCode: 'step_up_required',
  };

  it('rejects a malformed receipt', async () => {
    expect(await fail(consume('bad'))).toMatchObject({
      error: 'invalid_request',
      message: 'step_up_receipt is malformed',
      httpStatus: 400,
    });
    expect(await fail(consume('sua_0123456789abcdef0123'))).toMatchObject({ httpStatus: 400 });
  });

  it('consumes a matching receipt exactly once', async () => {
    const id = await receipt();
    const meta = await consume(id);
    expect(meta).toEqual({
      version: 1,
      receipt_id: id,
      action_id: expect.stringMatching(/^sua_/),
      method: 'portal_confirm',
      ...BINDING,
      issued_at: NOW,
      expires_at: NOW + 300_000,
    });
    expect(store().consumed[0]).toEqual({
      id,
      tenantId: TENANT,
      type: 'step_up_receipt',
      challenge: id,
    });
    expect(await fail(consume(id))).toMatchObject({
      ...required,
      message: 'Step-up receipt is invalid or expired',
    });
  });

  it('reports a failing consume as already used', async () => {
    const id = await receipt();
    store().failConsume = true;
    expect(await fail(consume(id))).toMatchObject({
      ...required,
      message: 'Step-up receipt has already been used',
    });
  });

  it('refuses unknown, mistyped, malformed and expired receipts', async () => {
    const invalid = { ...required, message: 'Step-up receipt is invalid or expired' };
    expect(await fail(consume('sur_0123456789abcdef0123'))).toMatchObject(invalid);

    const typed = await receipt();
    store().challenges.get(typed).type = 'step_up_token';
    expect(await fail(consume(typed))).toMatchObject(invalid);

    const broken = await receipt();
    for (const [field, value] of [
      ['version', 2],
      ['receipt_id', 1],
      ['action_id', 1],
      ['method', 1],
      ['tenantId', 1],
      ['actorId', 1],
      ['subjectId', 1],
      ['operationHash', 1],
      ['expires_at', 'x'],
    ] as const) {
      const original = store().challenges.get(broken).metadata;
      store().challenges.get(broken).metadata = { ...original, [field]: value };
      expect(await fail(consume(broken))).toMatchObject(invalid);
      store().challenges.get(broken).metadata = original;
    }
    store().challenges.get(broken).metadata = undefined;
    expect(await fail(consume(broken))).toMatchObject(invalid);

    const timed = await receipt();
    vi.setSystemTime(NOW + 300_000 - 1);
    await expect(consume(timed)).resolves.toBeDefined();
    const late = await receipt();
    vi.setSystemTime(NOW + 300_000 - 1 + 300_000);
    expect(await fail(consume(late))).toMatchObject(invalid);
  });

  it('refuses a receipt that is bound to another operation', async () => {
    const mismatch = { ...required, message: 'Step-up receipt does not match this operation' };
    const id = await receipt({ idempotencyKey: 'idem' });
    for (const over of [
      { tenantId: 'other' },
      { actorId: 'other' },
      { subjectId: 'other' },
      { operationHash: 'other' },
      { idempotencyKey: 'other' },
      { idempotencyKey: undefined },
    ]) {
      expect(await fail(consume(id, { idempotencyKey: 'idem', ...over }))).toMatchObject(mismatch);
    }
    expect(store().consumed).toHaveLength(0);
    await expect(consume(id, { idempotencyKey: 'idem' })).resolves.toMatchObject({
      idempotencyKey: 'idem',
    });
  });

  it('treats a missing idempotency key like an empty one', async () => {
    const id = await receipt();
    await expect(consume(id, { idempotencyKey: '' })).resolves.toBeDefined();
    const second = await receipt();
    await expect(consume(second, { idempotencyKey: undefined })).resolves.toBeDefined();
    const third = await receipt();
    expect(await fail(consume(third, { idempotencyKey: 'x' }))).toMatchObject({
      message: 'Step-up receipt does not match this operation',
    });
  });

  it('falls back to the creation time when issued_at is missing', async () => {
    const id = await receipt();
    delete store().challenges.get(id).metadata.issued_at;
    store().challenges.get(id).createdAt = NOW - 1;
    expect((await consume(id)).issued_at).toBe(NOW - 1);
  });
});
