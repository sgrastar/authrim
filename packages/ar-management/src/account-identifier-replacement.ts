import type { AccountDirectoryPublication } from '@authrim/ar-lib-core';
import type { Context } from 'hono';
import {
  executeWithActiveAccountPiiAnchor,
  AR_ERROR_CODES,
  CanonicalRuntimeUserStore,
  createAccountAuthContextFromHono,
  createLookupBlindIndexes,
  createPIIContextFromHono,
  encodeCanonicalSensitiveValueRef,
  type Env,
  getAccountDataContextFromHono,
  getLogger,
  getTenantIdFromContext,
  isAccountReauthFresh,
  normalizeLookupEmail,
  persistAccountEmailMutation,
  produceNotificationDelivery,
  resolveAccountReauthTtlSeconds,
  checkEmailRegistration,
} from '@authrim/ar-lib-core';
import { requireAccountSession, type AccountSession } from './account-page';
import { createLookupBucketWriteResolver } from './lookup-bucket-write-route';
import { loadLookupHmacRuntimeKeys } from './lookup-hmac-runtime';
import {
  IdentifierReplacementCoordinator,
  isPermanentIdentifierReplacementFailure,
} from './identifier-replacement-coordinator';
import { revokeIdentifierReplacementCredentials } from './identifier-replacement-credential-revocation';
import { IdentifierReplacementOperationRepository } from './identifier-replacement-operation';
import { publishAccountEmailAddition } from './account-identifier-addition';
import { recordAccountOperation } from './account-operation-log';

const CHALLENGE_TTL_SECONDS = 10 * 60;
const CONSUMED_CHALLENGE_RECOVERY_TTL_SECONDS = 2 * 60 * 60;
const ATTEMPT_LIMIT = 5;
const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{8,200}$/u;

interface ChallengeRow {
  tenant_id: string;
  account_id: string;
  normalized_value_json: string;
  value_sha256: string;
  otp_verifier: string;
  delivery_state: string;
  attempt_count: number;
  attempt_limit: number;
  expires_at: number;
  consumed_at: number | null;
  initiating_session_ref: string;
  recent_reauth_verified_at: number;
  operation_mode: 'addition' | 'replacement';
}

interface ExistingOperationRow {
  operation_id: string;
  idempotency_key_sha256: string;
  state: string;
}

function noStore(c: Context<{ Bindings: Env }>): void {
  c.header('Cache-Control', 'no-store');
  c.header('Pragma', 'no-cache');
}

async function sha256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

async function hmac(value: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(value));
  return Array.from(new Uint8Array(signature), (byte) => byte.toString(16).padStart(2, '0')).join(
    ''
  );
}

function otpSecret(env: Env): string {
  const value = env.OTP_HMAC_SECRET;
  if (!value || new TextEncoder().encode(value).byteLength < 32) {
    throw new Error('identifier_replacement_otp_unavailable');
  }
  return value;
}

function randomOtpCode(): string {
  const bytes = new Uint8Array(6);
  const digits: number[] = [];
  while (digits.length < 6) {
    crypto.getRandomValues(bytes);
    for (const byte of bytes) {
      if (byte >= 250) continue;
      digits.push(Math.floor(byte / 25));
      if (digits.length === 6) break;
    }
  }
  return digits.join('');
}

/** Whether the session was authenticated within the tenant's re-authentication window. */
async function recentlyAuthenticated(
  c: Context<{ Bindings: Env }>,
  session: AccountSession,
  now: number
): Promise<boolean> {
  const ttlSeconds = await resolveAccountReauthTtlSeconds(c.env, getTenantIdFromContext(c));
  return isAccountReauthFresh(session.authTime, now, ttlSeconds);
}

function constantTimeHexEqual(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1) {
    difference |= left.charCodeAt(index) ^ right.charCodeAt(index);
  }
  return difference === 0;
}

async function runtimeUser(c: Context<{ Bindings: Env }>, tenantId: string, accountId: string) {
  const auth = createAccountAuthContextFromHono(c, tenantId);
  const pii = createPIIContextFromHono(c, tenantId);
  const store = new CanonicalRuntimeUserStore({
    coreAdapter: auth.coreAdapter,
    piiAdapter: pii.defaultPiiAdapter,
    tenantId,
  });
  return { auth, pii, user: await store.findById(accountId) };
}

async function coordinatorFor(c: Context<{ Bindings: Env }>, tenantId: string) {
  const auth = createAccountAuthContextFromHono(c, tenantId);
  const pii = createPIIContextFromHono(c, tenantId);
  const lookupForBucket = await createLookupBucketWriteResolver(c.env);
  return new IdentifierReplacementCoordinator({
    webhookCoreForAccount: async () => auth.coreAdapter,
    pii: pii.defaultPiiAdapter,
    lookupForBucket,
    revokeCredentials: (input) =>
      revokeIdentifierReplacementCredentials({ env: c.env, core: auth.coreAdapter, ...input }),
    enqueueOldIdentifierNotification: async (input) => {
      await produceNotificationDelivery(c.env, {
        owner: { owner: 'tenant', tenantId: input.tenantId },
        intentId: `identifier-replaced:${input.operationId}`,
        outboxId: `notification:${input.operationId}`,
        notificationKind: 'account.identifier-replaced',
        accountId: input.accountId,
        idempotencyKey: `identifier-replaced:${input.operationId}`,
        expiresAt: Math.floor(Date.now() / 1000) + 24 * 60 * 60,
        payload: {
          channel: 'email',
          to: input.oldValue,
          from: c.env.EMAIL_FROM || 'noreply@authrim.dev',
          subject: 'Your account email address was changed',
          body: 'The email address for your account was changed. Contact your administrator if you did not request this change.',
        },
      });
    },
  });
}

function emailAdditionOperationId(challengeId: string): string {
  return `account-email-addition:${challengeId.slice('identifier-replacement-'.length)}`;
}

export async function addAccountEmail(
  c: Context<{ Bindings: Env }>,
  input: {
    tenantId: string;
    accountId: string;
    challengeId: string;
    email: string;
    idempotencyKeySha256: string;
    preparedPublication?: AccountDirectoryPublication;
    verified?: boolean;
  }
): Promise<string> {
  const accountData = getAccountDataContextFromHono(c);
  if (!accountData || accountData.legacyUserId !== input.accountId) {
    throw new Error('account_email_addition_context_invalid');
  }
  const auth = createAccountAuthContextFromHono(c, input.tenantId);
  const pii = createPIIContextFromHono(c, input.tenantId);
  if (!c.env.ACCOUNT_DIRECTORY) throw new Error('account_email_addition_directory_unavailable');
  const operationId = emailAdditionOperationId(input.challengeId);

  await publishAccountEmailAddition(
    c.env,
    {
      operationId,
      idempotencyKey: input.idempotencyKeySha256,
      tenantId: input.tenantId,
      accountId: accountData.accountId,
      email: input.email,
      routeProjection: accountData.membership.routeProjection,
    },
    {
      tenantCoreUsers: auth.coreAdapter,
      directory: c.env.ACCOUNT_DIRECTORY,
      preparedPublication: input.preparedPublication,
    }
  );

  const account = await auth.coreAdapter.queryOne<{
    id: string;
    primary_subject_id: string;
    tenant_id: string;
    user_id: string;
    account_type: string;
    registration_state: 'guest' | 'registered';
    directory_publication_state: string;
    lifecycle_state: string;
  }>(
    `SELECT id, primary_subject_id, tenant_id, user_id, account_type, registration_state,
       directory_publication_state, lifecycle_state FROM identity_accounts
      WHERE tenant_id = ? AND user_id = ? AND lifecycle_state = 'active'
      LIMIT 1`,
    [input.tenantId, input.accountId],
    { consistencyClass: 'primary_required' }
  );
  if (!account || account.id !== accountData.accountId) {
    throw new Error('account_email_addition_account_not_found');
  }
  const now = Date.now();
  await auth.coreAdapter.execute(
    `INSERT INTO contact_points (
       id, tenant_id, subject_id, account_id, contact_type, purpose, normalized_hash,
       value_storage_ref, display_label, is_primary, verification_state, lifecycle_state,
       created_at, updated_at, deleted_at
     ) VALUES (?, ?, ?, ?, 'email', 'primary', ?, ?, NULL, 1, ?, 'active', ?, ?, NULL)
     ON CONFLICT(id) DO UPDATE SET
       subject_id = excluded.subject_id,
       account_id = excluded.account_id,
       normalized_hash = excluded.normalized_hash,
       value_storage_ref = excluded.value_storage_ref,
       is_primary = 1,
       verification_state = excluded.verification_state,
       lifecycle_state = 'active',
       updated_at = excluded.updated_at,
       deleted_at = NULL
     WHERE contact_points.tenant_id = excluded.tenant_id
       AND contact_points.contact_type = 'email'`,
    [
      `contact:${input.accountId}:email`,
      input.tenantId,
      account.primary_subject_id,
      account.id,
      `canonical-sensitive:${input.accountId}:email`,
      encodeCanonicalSensitiveValueRef({
        tenantId: input.tenantId,
        userId: input.accountId,
        field: 'email',
      }),
      input.verified === false ? 'unverified' : 'verified',
      now,
      now,
    ]
  );
  const contact = await auth.coreAdapter.queryOne<{
    account_id: string;
    subject_id: string;
    verification_state: string;
    lifecycle_state: string;
  }>(
    `SELECT account_id, subject_id, verification_state, lifecycle_state
       FROM contact_points WHERE id = ? AND tenant_id = ? AND contact_type = 'email'`,
    [`contact:${input.accountId}:email`, input.tenantId],
    { consistencyClass: 'primary_required' }
  );
  if (
    contact?.account_id !== account.id ||
    contact.subject_id !== account.primary_subject_id ||
    contact.verification_state !== (input.verified === false ? 'unverified' : 'verified') ||
    contact.lifecycle_state !== 'active'
  ) {
    throw new Error('account_email_addition_contact_conflict');
  }
  await persistAccountEmailMutation(pii.defaultPiiAdapter, account, input.email, {
    onlyIfAbsent: true,
    now,
  });
  const reflected = await pii.defaultPiiAdapter.queryOne<{ email: string | null }>(
    `SELECT email FROM account_pii_records
      WHERE tenant_id = ? AND user_id = ?
        AND lifecycle_state = 'active'`,
    [input.tenantId, input.accountId],
    { consistencyClass: 'primary_required' }
  );
  if (reflected?.email !== input.email) {
    throw new Error('account_email_addition_authoritative_conflict');
  }
  return operationId;
}

export async function addVerifiedAccountEmail(
  c: Context<{ Bindings: Env }>,
  input: Omit<Parameters<typeof addAccountEmail>[1], 'verified'>
): Promise<string> {
  return addAccountEmail(c, { ...input, verified: true });
}

export async function startAccountIdentifierReplacementHandler(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  noStore(c);
  const accountSession = await requireAccountSession(c);
  if (accountSession instanceof Response) return accountSession;
  const now = Math.floor(Date.now() / 1000);
  if (accountSession.isGuestSession) return c.json({ error: 'guest_registration_required' }, 403);
  if (!(await recentlyAuthenticated(c, accountSession, now))) {
    return c.json(
      {
        error: 'reauthentication_required',
        error_description: 'Recent authentication is required',
        reauth_required: true,
      },
      403
    );
  }
  let body: { email?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      { error: 'invalid_request', error_description: 'Request body must be JSON' },
      400
    );
  }
  if (typeof body.email !== 'string' || body.email.length > 320) {
    return c.json(
      { error: 'invalid_request', error_description: 'A valid email is required' },
      400
    );
  }
  let newEmail: string;
  try {
    newEmail = normalizeLookupEmail(body.email);
  } catch {
    return c.json(
      { error: 'invalid_request', error_description: 'A valid email is required' },
      400
    );
  }
  const tenantId = getTenantIdFromContext(c);
  const { pii, user } = await runtimeUser(c, tenantId, accountSession.userId);
  if (!user) {
    return c.json({ error: 'not_found', error_description: 'Account was not found' }, 404);
  }
  if (user.email && normalizeLookupEmail(user.email) === newEmail) {
    return c.json({ error: 'invalid_request', error_description: 'Email is unchanged' }, 400);
  }
  const secret = otpSecret(c.env);
  const challengeId = `identifier-replacement-${crypto.randomUUID()}`;
  const code = randomOtpCode();
  const verifier = await hmac(`${challengeId}\0${code}`, secret);
  const newValueHash = await sha256(newEmail);
  // K1: the challenge is created only while the account's PII anchor is active.
  await executeWithActiveAccountPiiAnchor(
    pii.defaultPiiAdapter,
    { tenantId, userId: accountSession.userId },
    [
      {
        sql: `INSERT INTO pii_identity_operations (
       operation_id, challenge_id, tenant_id, operation_kind, account_id, user_id,
       identifier_kind, raw_payload_json, value_sha256, challenge_verifier, state,
       attempt_limit, expires_at, initiating_session_ref, recent_reauth_verified_at,
       operation_mode, created_at, updated_at
     ) VALUES (?, ?, ?, 'identifier_challenge', ?, ?, 'email_exact', ?, ?, ?, 'pending', ?, ?, ?, ?, ?, ?, ?)`,
        params: [
          challengeId,
          challengeId,
          tenantId,
          accountSession.userId,
          accountSession.userId,
          JSON.stringify(newEmail),
          newValueHash,
          verifier,
          ATTEMPT_LIMIT,
          now + CHALLENGE_TTL_SECONDS,
          accountSession.sessionId,
          accountSession.authTime,
          user.email ? 'replacement' : 'addition',
          now,
          now,
        ],
      },
    ]
  );
  let deliveryState: 'sent' | 'failed' = 'failed';
  let deliveryFailureCode = 'notification_delivery_dispatch_exception';
  try {
    const delivery = await produceNotificationDelivery(c.env, {
      owner: { owner: 'tenant', tenantId },
      intentId: `identifier-replacement-otp:${challengeId}`,
      outboxId: `notification:${challengeId}`,
      notificationKind: 'account.identifier-replacement-otp',
      accountId: accountSession.userId,
      idempotencyKey: `identifier-replacement-otp:${challengeId}`,
      expiresAt: now + CHALLENGE_TTL_SECONDS,
      payload: {
        channel: 'email',
        to: newEmail,
        from: c.env.EMAIL_FROM || 'noreply@authrim.dev',
        subject: 'Confirm your new email address',
        body: `Your confirmation code is ${code}. It expires in 10 minutes.`,
      },
    });
    deliveryState = delivery.delivery === 'delivered' ? 'sent' : 'failed';
    if (delivery.delivery === 'permanent_failure') {
      deliveryFailureCode = 'notification_delivery_permanent_failure';
    } else if (delivery.delivery === 'pending') {
      deliveryFailureCode = 'notification_delivery_pending';
    }
  } catch {
    deliveryState = 'failed';
  }
  await pii.defaultPiiAdapter.execute(
    `UPDATE pii_identity_operations
        SET state = ?, updated_at = ?
      WHERE operation_id = ? AND operation_kind = 'identifier_challenge' AND state = 'pending'`,
    [deliveryState, now, challengeId]
  );
  if (deliveryState === 'failed') {
    const errorId = challengeId.slice('identifier-replacement-'.length);
    getLogger(c)
      .module('ACCOUNT-IDENTIFIER-REPLACEMENT')
      .warn('Email verification delivery failed', {
        action: 'identifier_replacement_verification_delivery',
        errorCode: AR_ERROR_CODES.USER_EMAIL_DELIVERY_FAILED,
        errorId,
        challengeId,
        deliveryFailureCode,
      });
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'Email delivery failed',
        error_code: AR_ERROR_CODES.USER_EMAIL_DELIVERY_FAILED,
        error_id: errorId,
      },
      503
    );
  }
  return c.json({ challenge_id: challengeId, expires_in: CHALLENGE_TTL_SECONDS }, 202);
}

async function recordResumeFailure(
  c: Context<{ Bindings: Env }>,
  input: { operationId: string; tenantId: string; accountId: string; leaseOwner: string },
  now: number,
  error: unknown
): Promise<void> {
  try {
    const pii = createPIIContextFromHono(c, input.tenantId);
    if (isPermanentIdentifierReplacementFailure(error)) {
      const operation = await pii.defaultPiiAdapter.queryOne<{ state: string }>(
        `SELECT state FROM pii_identity_operations WHERE operation_id = ? AND operation_kind = 'identifier_replacement'`,
        [input.operationId],
        { consistencyClass: 'primary_required' }
      );
      const nextState =
        operation?.state === 'directory_pending' ||
        operation?.state === 'authoritative_switch_pending'
          ? 'canceled'
          : 'blocked_forward_repair';
      await pii.defaultPiiAdapter.batch([
        {
          sql: `UPDATE pii_identity_operations
                   SET state = ?, error_code = 'identifier_replacement_permanent_failure',
                       next_attempt_at = NULL, updated_at = ?
                 WHERE operation_id = ? AND operation_kind = 'identifier_replacement'
                   AND state NOT IN ('completed', 'canceled', 'blocked_forward_repair')`,
          params: [nextState, now, input.operationId],
        },
        {
          sql: `UPDATE pii_event_outbox
                   SET status = 'blocked', lock_owner = NULL, lock_expires_at = NULL,
                       next_attempt_at = 0,
                       last_error = 'identifier_replacement_permanent_failure', updated_at = ?
                 WHERE topic = 'identifier.replacement' AND partition_key = ?
                   AND status = 'processing' AND lock_owner = ?`,
          params: [now, input.operationId, input.leaseOwner],
        },
      ]);
      return;
    }
    await pii.defaultPiiAdapter.batch([
      {
        sql: `UPDATE pii_identity_operations
                 SET attempt_count = attempt_count + 1, next_attempt_at = ?,
                     error_code = 'identifier_replacement_retryable', updated_at = ?
               WHERE operation_id = ? AND operation_kind = 'identifier_replacement'
                 AND tenant_id = ? AND account_id = ?
                 AND state NOT IN ('completed', 'canceled', 'blocked_forward_repair')`,
        params: [now + 30, now, input.operationId, input.tenantId, input.accountId],
      },
      {
        sql: `UPDATE pii_event_outbox
                 SET status = 'retry', lock_owner = NULL, lock_expires_at = NULL,
                     next_attempt_at = ?,
                     last_error = 'identifier_replacement_retryable', updated_at = ?
               WHERE topic = 'identifier.replacement' AND partition_key = ?
                 AND status = 'processing' AND lock_owner = ?`,
        params: [now + 30, now, input.operationId, input.leaseOwner],
      },
    ]);
  } catch {
    // The original operation remains durable and the scheduled scanner will retry it.
  }
}

export async function resumeIdentifierReplacementOperation(
  c: Context<{ Bindings: Env }>,
  input: { operationId: string; tenantId: string; accountId: string }
): Promise<string | null> {
  const now = Math.floor(Date.now() / 1000);
  const leaseOwner = `request-${crypto.randomUUID()}`;
  const pii = createPIIContextFromHono(c, input.tenantId);
  const claimed = await pii.defaultPiiAdapter.execute(
    `UPDATE pii_event_outbox
        SET status = 'processing', attempt_count = attempt_count + 1,
            lock_owner = ?, lock_expires_at = ?, next_attempt_at = 0,
            last_error = NULL, updated_at = ?
      WHERE topic = 'identifier.replacement' AND partition_key = ? AND (
        (status IN ('pending', 'retry') AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
        OR (status = 'processing' AND lock_expires_at IS NOT NULL AND lock_expires_at <= ?)
      ) AND EXISTS (
        SELECT 1 FROM pii_identity_operations operation
         WHERE operation.operation_id = pii_event_outbox.partition_key
           AND operation.operation_kind = 'identifier_replacement'
           AND operation.expires_at > ?
           AND operation.state NOT IN ('completed', 'canceled', 'blocked_forward_repair')
      )`,
    [leaseOwner, now + 120, now, input.operationId, now, now, now]
  );
  if (claimed.rowsAffected !== 1) return null;
  try {
    return (await (await coordinatorFor(c, input.tenantId)).resume(input)).state;
  } catch (error) {
    await recordResumeFailure(c, { ...input, leaseOwner }, now, error);
    getLogger(c)
      .module('ACCOUNT-IDENTIFIER-REPLACEMENT')
      .warn('Identifier replacement queued for forward repair', {
        action: 'identifier_replacement_resume',
        operationId: input.operationId,
        errorCode: 'identifier_replacement_resume_failed',
      });
    return null;
  }
}

async function operationResponse(
  c: Context<{ Bindings: Env }>,
  input: { operationId: string; tenantId: string; accountId: string }
): Promise<Response> {
  let state = await resumeIdentifierReplacementOperation(c, input);
  if (state === 'completed') {
    await recordAccountOperation(c, {
      userId: input.accountId,
      action: 'account.email.changed',
      resourceType: 'email',
      resourceId: input.operationId,
    });
  }
  if (!state) {
    const pii = createPIIContextFromHono(c, input.tenantId);
    const reflected = await pii.defaultPiiAdapter.queryOne<{ state: string }>(
      `SELECT state FROM pii_identity_operations
        WHERE operation_id = ? AND operation_kind = 'identifier_replacement'
          AND tenant_id = ? AND account_id = ?`,
      [input.operationId, input.tenantId, input.accountId],
      { consistencyClass: 'primary_required' }
    );
    state = reflected?.state ?? 'processing';
  }
  return c.json(
    {
      operation: {
        id: input.operationId,
        state,
        status_url: `/api/account/identifier-replacements/${encodeURIComponent(input.operationId)}`,
      },
    },
    state === 'completed' ? 200 : 202
  );
}

export async function completeAccountIdentifierReplacementHandler(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  noStore(c);
  const accountSession = await requireAccountSession(c);
  if (accountSession instanceof Response) return accountSession;
  const now = Math.floor(Date.now() / 1000);
  if (accountSession.isGuestSession) return c.json({ error: 'guest_registration_required' }, 403);
  if (!(await recentlyAuthenticated(c, accountSession, now))) {
    return c.json(
      {
        error: 'reauthentication_required',
        error_description: 'Recent authentication is required',
      },
      403
    );
  }
  let body: { challenge_id?: unknown; code?: unknown };
  try {
    body = await c.req.json();
  } catch {
    return c.json(
      { error: 'invalid_request', error_description: 'Request body must be JSON' },
      400
    );
  }
  if (
    typeof body.challenge_id !== 'string' ||
    typeof body.code !== 'string' ||
    !/^identifier-replacement-[a-f0-9-]{36}$/u.test(body.challenge_id) ||
    !/^\d{6}$/u.test(body.code)
  ) {
    return c.json(
      { error: 'invalid_request', error_description: 'challenge_id and 6 digit code are required' },
      400
    );
  }
  const idempotencyKey = c.req.header('Idempotency-Key');
  if (!idempotencyKey || !IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
    return c.json(
      { error: 'invalid_request', error_description: 'A valid Idempotency-Key is required' },
      400
    );
  }
  const tenantId = getTenantIdFromContext(c);
  const pii = createPIIContextFromHono(c, tenantId);
  const idempotencyKeySha256 = await sha256(idempotencyKey);
  const existing = await pii.defaultPiiAdapter.queryOne<ExistingOperationRow>(
    `SELECT operation_id, idempotency_key_sha256, state
       FROM pii_identity_operations
      WHERE operation_kind = 'identifier_replacement'
        AND challenge_id = ? AND tenant_id = ? AND account_id = ?`,
    [body.challenge_id, tenantId, accountSession.userId],
    { consistencyClass: 'primary_required' }
  );
  if (existing) {
    if (existing.idempotency_key_sha256 !== idempotencyKeySha256) {
      return c.json({ error: 'conflict', error_description: 'Idempotency key conflict' }, 409);
    }
    return operationResponse(c, {
      operationId: existing.operation_id,
      tenantId,
      accountId: accountSession.userId,
    });
  }
  const challenge = await pii.defaultPiiAdapter.queryOne<ChallengeRow>(
    `SELECT tenant_id, account_id, raw_payload_json AS normalized_value_json, value_sha256,
            challenge_verifier AS otp_verifier,
            CASE WHEN state = 'consumed' THEN 'sent' ELSE state END AS delivery_state,
            attempt_count, attempt_limit, expires_at, consumed_at,
            initiating_session_ref, recent_reauth_verified_at, operation_mode
       FROM pii_identity_operations
      WHERE operation_kind = 'identifier_challenge' AND operation_id = ?`,
    [body.challenge_id],
    { consistencyClass: 'primary_required' }
  );
  if (
    !challenge ||
    challenge.tenant_id !== tenantId ||
    challenge.account_id !== accountSession.userId ||
    challenge.initiating_session_ref !== accountSession.sessionId ||
    challenge.delivery_state !== 'sent' ||
    (challenge.consumed_at === null && challenge.expires_at < now) ||
    (challenge.consumed_at !== null &&
      now > challenge.consumed_at + CONSUMED_CHALLENGE_RECOVERY_TTL_SECONDS) ||
    (challenge.consumed_at === null && challenge.attempt_count >= challenge.attempt_limit)
  ) {
    return c.json({ error: 'invalid_code', error_description: 'Code is invalid or expired' }, 400);
  }
  const suppliedVerifier = await hmac(`${body.challenge_id}\0${body.code}`, otpSecret(c.env));
  const verifierMatches = constantTimeHexEqual(suppliedVerifier, challenge.otp_verifier);
  if (challenge.consumed_at === null) {
    const consumed = await pii.defaultPiiAdapter.execute(
      `UPDATE pii_identity_operations
          SET attempt_count = attempt_count + 1,
              state = CASE WHEN challenge_verifier = ? THEN 'consumed' ELSE state END,
              consumed_at = CASE WHEN challenge_verifier = ? THEN ? ELSE consumed_at END,
              updated_at = ?
        WHERE operation_id = ? AND operation_kind = 'identifier_challenge'
          AND state = 'sent' AND consumed_at IS NULL
          AND expires_at >= ? AND attempt_count < attempt_limit`,
      [suppliedVerifier, suppliedVerifier, now, now, body.challenge_id, now]
    );
    if (consumed.rowsAffected !== 1 || !verifierMatches) {
      return c.json(
        { error: 'invalid_code', error_description: 'Code is invalid or expired' },
        400
      );
    }
  } else if (!verifierMatches || challenge.consumed_at > challenge.expires_at) {
    return c.json({ error: 'invalid_code', error_description: 'Code is invalid or expired' }, 400);
  }
  const newEmail = JSON.parse(challenge.normalized_value_json) as unknown;
  if (typeof newEmail !== 'string') {
    return c.json({ error: 'server_error', error_description: 'Challenge is invalid' }, 500);
  }
  const { pii: runtimePii, user } = await runtimeUser(c, tenantId, accountSession.userId);
  if (!user) {
    return c.json({ error: 'not_found', error_description: 'Account was not found' }, 404);
  }
  // A new address of an account deleted within the retention period, where the tenant blocks
  // re-registration: answered as an address in use is, once the code to it is verified. An
  // addition refuses one at once; a replacement's operation is recorded canceled, as its
  // reservation conflict would leave it (below).
  const registration = await checkEmailRegistration(c.env, { tenantId, email: newEmail });
  if (registration === 'unavailable') {
    c.header('Retry-After', '5');
    return c.json(
      { error: 'temporarily_unavailable', error_description: 'Try again shortly' },
      503
    );
  }
  if (challenge.operation_mode === 'addition' && registration === 'blocked') {
    return c.json({ error: 'conflict', error_description: 'Email address is already in use' }, 409);
  }
  if (challenge.operation_mode === 'addition') {
    if (user.email && normalizeLookupEmail(user.email) !== newEmail) {
      return c.json(
        { error: 'conflict', error_description: 'An email address was added concurrently' },
        409
      );
    }
    const emailWasAlreadyAdded = Boolean(user.email);
    let operationId: string;
    try {
      operationId = await addVerifiedAccountEmail(c, {
        tenantId,
        accountId: accountSession.userId,
        challengeId: body.challenge_id,
        email: newEmail,
        idempotencyKeySha256,
      });
    } catch (error) {
      if (
        error instanceof Error &&
        [
          'directory_identifier_reservation_conflict',
          'account_identifier_addition_outbox_conflict',
          'account_email_addition_contact_conflict',
          'account_email_addition_authoritative_conflict',
        ].includes(error.message)
      ) {
        return c.json(
          { error: 'conflict', error_description: 'Email address is already in use' },
          409
        );
      }
      throw error;
    }
    if (!emailWasAlreadyAdded) {
      await recordAccountOperation(c, {
        userId: accountSession.userId,
        action: 'account.email.added',
        resourceType: 'email',
        resourceId: operationId,
      });
    }
    return c.json({ operation: { id: operationId, state: 'completed' } });
  }
  if (!user.email) {
    return c.json({ error: 'not_found', error_description: 'Account email was not found' }, 404);
  }
  const oldEmail = normalizeLookupEmail(user.email);
  if (oldEmail === newEmail) {
    return c.json({ error: 'invalid_request', error_description: 'Email is unchanged' }, 400);
  }
  const keys = (await loadLookupHmacRuntimeKeys(c.env)).readKeys;
  const [oldIndexes, newIndexes] = await Promise.all([
    createLookupBlindIndexes('email_exact', oldEmail, keys),
    createLookupBlindIndexes('email_exact', newEmail, keys),
  ]);
  const operationId = `identifier-replacement:${body.challenge_id.slice('identifier-replacement-'.length)}`;
  const outboxId = `identifier-replacement-outbox:${body.challenge_id.slice('identifier-replacement-'.length)}`;
  const oldValueSha256 = await sha256(oldEmail);
  const requestFingerprintSha256 = await sha256(
    JSON.stringify({
      tenantId,
      accountId: accountSession.userId,
      oldValueSha256,
      newValueSha256: challenge.value_sha256,
    })
  );
  const repository = new IdentifierReplacementOperationRepository(runtimePii.defaultPiiAdapter);
  try {
    await repository.create({
      operationId,
      outboxId,
      tenantId,
      accountId: accountSession.userId,
      authority: 'self_service',
      actorRef: accountSession.userId,
      idempotencyKeySha256,
      requestFingerprintSha256,
      challengeId: body.challenge_id,
      initiatingSessionRef: accountSession.sessionId,
      oldValue: oldEmail,
      newValue: newEmail,
      oldValueSha256,
      newValueSha256: challenge.value_sha256,
      oldIndexes,
      newIndexes,
      authorityEvidence: {
        authority: 'account_session',
        recentReauthVerifiedAt: challenge.recent_reauth_verified_at,
      },
      verificationEvidence: { method: 'email_otp', verifiedAt: now },
      // As an address in use ends: canceled before any reservation, with the permanent-failure
      // code a reservation conflict leaves, written with the operation so it is never runnable.
      ...(registration === 'blocked'
        ? { canceledAs: 'identifier_replacement_permanent_failure' as const }
        : {}),
    });
  } catch (error) {
    const active = await runtimePii.defaultPiiAdapter.queryOne<{ operation_id: string }>(
      `SELECT operation_id
         FROM pii_identity_operations
        WHERE operation_kind = 'identifier_replacement'
          AND tenant_id = ? AND account_id = ? AND identifier_kind = 'email_exact'
          AND state NOT IN ('completed', 'canceled')`,
      [tenantId, accountSession.userId],
      { consistencyClass: 'primary_required' }
    );
    if (active) {
      return c.json(
        { error: 'conflict', error_description: 'An email change is already active' },
        409
      );
    }
    throw error;
  }
  return operationResponse(c, { operationId, tenantId, accountId: accountSession.userId });
}

export async function getAccountIdentifierReplacementHandler(
  c: Context<{ Bindings: Env }>
): Promise<Response> {
  noStore(c);
  const accountSession = await requireAccountSession(c);
  if (accountSession instanceof Response) return accountSession;
  const operationId = c.req.param('id');
  if (!operationId || !/^identifier-replacement:[a-f0-9-]{36}$/u.test(operationId)) {
    return c.json({ error: 'not_found', error_description: 'Operation was not found' }, 404);
  }
  const tenantId = getTenantIdFromContext(c);
  const pii = createPIIContextFromHono(c, tenantId);
  const operationScope = await pii.defaultPiiAdapter.queryOne<{
    operation_id: string;
    state: string;
  }>(
    `SELECT operation_id, state
       FROM pii_identity_operations
      WHERE operation_id = ? AND operation_kind = 'identifier_replacement'
        AND tenant_id = ? AND account_id = ? AND authority = 'self_service'`,
    [operationId, tenantId, accountSession.userId],
    { consistencyClass: 'primary_required' }
  );
  if (!operationScope) {
    return c.json({ error: 'not_found', error_description: 'Operation was not found' }, 404);
  }
  if (!['completed', 'canceled', 'blocked_forward_repair'].includes(operationScope.state)) {
    const resumedState = await resumeIdentifierReplacementOperation(c, {
      operationId,
      tenantId,
      accountId: accountSession.userId,
    });
    if (resumedState === 'completed') {
      await recordAccountOperation(c, {
        userId: accountSession.userId,
        action: 'account.email.changed',
        resourceType: 'email',
        resourceId: operationId,
      });
    }
  }
  const row = await pii.defaultPiiAdapter.queryOne<{
    operation_id: string;
    state: string;
    error_code: string | null;
    created_at: number;
    updated_at: number;
    completed_at: number | null;
  }>(
    `SELECT operation_id, state, error_code, created_at, updated_at, completed_at
       FROM pii_identity_operations
      WHERE operation_id = ? AND operation_kind = 'identifier_replacement'
        AND tenant_id = ? AND account_id = ? AND authority = 'self_service'`,
    [operationId, tenantId, accountSession.userId],
    { consistencyClass: 'primary_required' }
  );
  if (!row)
    return c.json({ error: 'not_found', error_description: 'Operation was not found' }, 404);
  return c.json({
    operation: {
      id: row.operation_id,
      state: row.state,
      error_code:
        row.state === 'blocked_forward_repair' ? 'identifier_replacement_forward_repair' : null,
      created_at: row.created_at,
      updated_at: row.updated_at,
      completed_at: row.completed_at,
    },
  });
}
