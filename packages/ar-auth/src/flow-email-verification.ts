import type { RuntimeChallengeStore } from './flow-authentication-context';
import type { Context } from 'hono';
import {
  buildDOKey,
  CanonicalRuntimeUserStore,
  createAccountAuthContextFromHono,
  createPIIContextFromHono,
  getChallengeStoreByChallengeId,
  getSessionStoreBySessionId,
  getTenantIdFromContext,
  produceNotificationDelivery,
  resolveAccountDataContextFromHono,
  resolveEmailSendLimit,
  resolveEmailCodeTtlSeconds,
  CREDENTIALS_SETTINGS_META,
  type Env,
} from '@authrim/ar-lib-core';
import { FLOW_SESSION_CONTEXT } from './flow-authentication-context';
import { readRuntimeEmailVerificationStep } from './login-runtime-flow';
import { generateEmailCode, hashEmailCode, verifyEmailCodeHash } from './utils/email-code-utils';
import { getEmailCodeHtml, getEmailCodeText } from './utils/email/templates';

type AuthContext = Context<{ Bindings: Env }>;
const MAX_TTL = CREDENTIALS_SETTINGS_META['credentials.email_code_ttl'].max ?? 900;
function error(c: AuthContext, code: string, status: 400 | 403 | 409 | 429 | 503) {
  const field =
    code === 'invalid_code'
      ? 'code'
      : ['invalid_email', 'email_mismatch'].includes(code)
        ? 'email'
        : undefined;
  const description =
    code === 'invalid_code'
      ? 'The verification code is invalid or expired.'
      : code === 'invalid_email'
        ? 'Enter a valid email address.'
        : code === 'email_mismatch'
          ? 'The verified address cannot be changed by this step.'
          : 'Email verification could not be completed.';
  return c.json(
    {
      error: code,
      error_description: description,
      ...(field ? { field } : {}),
      category: status === 403 ? 'security_error' : 'recoverable',
      action: status === 403 ? 'restart_interaction' : 'retry_step',
    },
    status
  );
}

async function prepare(c: AuthContext, body: Record<string, unknown>) {
  const session = c.get(FLOW_SESSION_CONTEXT);
  const step = await readRuntimeEmailVerificationStep(c, body);
  if (!session || !step || step.user_id !== session.userId) return null;
  const tenantId = getTenantIdFromContext(c);
  await resolveAccountDataContextFromHono(c, session.userId);
  const auth = createAccountAuthContextFromHono(c, tenantId);
  const pii = createPIIContextFromHono(c, tenantId);
  const users = new CanonicalRuntimeUserStore({
    coreAdapter: auth.coreAdapter,
    piiAdapter: pii.defaultPiiAdapter,
    tenantId,
  });
  const user = await users.findById(session.userId, { includeInactive: true });
  if (!user || user.active !== 1) return null;
  return { session, step, tenantId, users, user };
}

/** Prove an address for the existing Flow account; never signs up or switches accounts. */
export async function loginRuntimeEmailSendHandler(c: AuthContext) {
  c.header('Cache-Control', 'no-store');
  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return error(c, 'invalid_request', 400);
  try {
    const flow = await prepare(c, body);
    if (!flow) return error(c, 'invalid_flow_authorization', 403);
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/u.test(email))
      return error(c, 'invalid_email', 400);
    // An existing verified address cannot be changed by a registration verification screen.
    if (flow.user.email_verified === 1 && flow.user.email?.toLowerCase() !== email)
      return error(c, 'email_mismatch', 409);
    const limit = await resolveEmailSendLimit(c.env, flow.tenantId);
    const limiter = c.env.RATE_LIMITER.get(
      c.env.RATE_LIMITER.idFromName(buildDOKey('rate-limit', 'email-code', flow.tenantId))
    );
    const accountLimit = await limiter.incrementRpc(`flow_email_account:${flow.user.id}`, limit);
    if (!accountLimit.allowed) return error(c, 'rate_limit_exceeded', 429);
    const allowed = await limiter.incrementRpc(`direct_email_code:${email}`, limit);
    if (!allowed.allowed) return error(c, 'rate_limit_exceeded', 429);
    const attemptId = crypto.randomUUID();
    const ttl = Math.min(
      await resolveEmailCodeTtlSeconds(c.env, flow.tenantId),
      Math.floor(flow.step.expires_at - Date.now() / 1000)
    );
    if (ttl <= 0) return error(c, 'invalid_flow_authorization', 403);
    const existing = await flow.users.findByEmail(email, { includeInactive: true });
    // Indistinguishable acceptance when another account owns the address.
    if (existing && existing.id !== flow.user.id)
      return c.json({ attempt_id: attemptId, expires_in: ttl });
    const secret = c.env.OTP_HMAC_SECRET;
    if (!secret) return error(c, 'temporarily_unavailable', 503);
    const code = generateEmailCode(),
      issuedAt = Date.now();
    const store = (await getChallengeStoreByChallengeId(
      c.env,
      attemptId,
      flow.tenantId
    )) as RuntimeChallengeStore;
    await store.storeChallengeRpc({
      id: `flow_email:${attemptId}`,
      tenantId: flow.tenantId,
      type: 'flow_email_verification',
      userId: flow.user.id,
      email,
      challenge: await hashEmailCode(code, email, attemptId, issuedAt, secret),
      ttl,
      metadata: {
        interaction_id: flow.step.id,
        step_id: flow.step.current_step_id,
        issued_at: issuedAt,
      },
    });
    try {
      const template = { email, code, expiresInMinutes: Math.ceil(ttl / 60), appName: 'Authrim' };
      const delivery = await produceNotificationDelivery(c.env, {
        owner: { owner: 'tenant', tenantId: flow.tenantId },
        intentId: `flow-email:${attemptId}`,
        outboxId: `notification:${attemptId}`,
        notificationKind: 'auth.direct-email-code',
        accountId: flow.user.id,
        idempotencyKey: `flow-email:${attemptId}`,
        expiresAt: Math.floor(issuedAt / 1000) + ttl,
        payload: {
          channel: 'email',
          to: email,
          from: c.env.EMAIL_FROM || 'noreply@authrim.dev',
          subject: 'Your verification code',
          body: getEmailCodeHtml(template),
          metadata: { textBody: getEmailCodeText(template) },
        },
      });
      if (delivery.delivery === 'permanent_failure') throw new Error('delivery_failed');
    } catch {
      await store.deleteChallengeRpc(`flow_email:${attemptId}`);
      return error(c, 'temporarily_unavailable', 503);
    }
    return c.json({ attempt_id: attemptId, expires_in: ttl });
  } catch {
    return error(c, 'temporarily_unavailable', 503);
  }
}

export async function loginRuntimeEmailVerifyHandler(c: AuthContext) {
  c.header('Cache-Control', 'no-store');
  const body = await c.req
    .json<Record<string, unknown>>()
    .catch((): Record<string, unknown> => ({}));
  if (!body || typeof body !== 'object' || Array.isArray(body))
    return error(c, 'invalid_request', 400);
  try {
    const flow = await prepare(c, body);
    if (!flow) return error(c, 'invalid_flow_authorization', 403);
    if (
      typeof body.attempt_id !== 'string' ||
      body.attempt_id.length > 128 ||
      typeof body.code !== 'string' ||
      !/^\d{6}$/u.test(body.code)
    )
      return error(c, 'invalid_request', 400);
    const attemptId = body.attempt_id;
    const limiter = c.env.RATE_LIMITER.get(
      c.env.RATE_LIMITER.idFromName(buildDOKey('rate-limit', 'email-code-verify', flow.tenantId))
    );
    const attempts = await limiter.incrementRpc(`flow_email:${attemptId}`, {
      windowSeconds: MAX_TTL,
      maxRequests: 5,
    });
    if (!attempts.allowed) return error(c, 'rate_limit_exceeded', 429);
    const store = (await getChallengeStoreByChallengeId(
      c.env,
      attemptId,
      flow.tenantId
    )) as RuntimeChallengeStore;
    const record = await store.getChallengeRpc(`flow_email:${attemptId}`);
    const secret = c.env.OTP_HMAC_SECRET;
    if (
      !record ||
      record.type !== 'flow_email_verification' ||
      record.tenantId !== flow.tenantId ||
      record.consumed ||
      record.expiresAt <= Date.now() ||
      record.userId !== flow.user.id ||
      record.metadata?.interaction_id !== flow.step.id ||
      record.metadata.step_id !== flow.step.current_step_id ||
      typeof record.metadata.issued_at !== 'number' ||
      !record.email ||
      !secret ||
      !(await verifyEmailCodeHash(
        body.code,
        record.email,
        attemptId,
        record.metadata.issued_at,
        record.challenge,
        secret
      ))
    )
      return error(c, 'invalid_code', 400);
    const existing = await flow.users.findByEmail(record.email, { includeInactive: true });
    if (
      (existing && existing.id !== flow.user.id) ||
      (flow.user.email_verified === 1 && flow.user.email?.toLowerCase() !== record.email)
    )
      return error(c, 'invalid_code', 400);
    await store.consumeChallengeRpc({
      id: record.id,
      tenantId: flow.tenantId,
      type: 'flow_email_verification',
      challenge: record.challenge,
    });
    if (
      flow.user.email?.toLowerCase() !== record.email &&
      !(await flow.users.updateProfileFields(flow.user.id, { email: record.email }))
    )
      return error(c, 'temporarily_unavailable', 503);
    if (!(await flow.users.markEmailVerified(flow.user.id)))
      return error(c, 'temporarily_unavailable', 503);
    const { stub } = getSessionStoreBySessionId(c.env, flow.session.id, flow.tenantId);
    if (
      !(await stub.updateSessionDataRpc(flow.session.id, {
        flow_email_verified_at: Math.floor(Date.now() / 1000),
      }))
    )
      return error(c, 'temporarily_unavailable', 503);
    return c.json({ verified: true });
  } catch {
    return error(c, 'temporarily_unavailable', 503);
  }
}
