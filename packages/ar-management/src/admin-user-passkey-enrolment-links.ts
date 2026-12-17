/**
 * Passkey enrolment links for an existing end user, on the Admin API.
 *
 * An administrator issues a single-use link; the user opens it on the login UI and registers a
 * passkey. The link row and its operations live in ar-lib-core (`passkey-enrolment-link`); this
 * module is the HTTP side: validation, the administrator's step-up, the audited run, and the one
 * response that carries the link.
 *
 * The link is a bearer secret. It leaves this module in the issuing response only: it is not
 * stored (the row keeps the SHA-256 of the token), not logged, not echoed to audit (audit gets the
 * first 8 hex characters of the hash), and the route is deliberately not behind the idempotency
 * middleware, which stores response bodies.
 */
import type { Context } from 'hono';
import {
  ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE,
  AuditLogDeliveryError,
  beginAccountLifecycleAudit,
  buildEnrolmentLinkUrl,
  enrolmentLinkBoundToAccount,
  generateEnrolmentToken,
  getLogger,
  getTenantIdFromContext,
  hashEnrolmentToken,
  issueEnrolmentLink,
  readAccountGateSnapshot,
  readEnrolmentLink,
  resolveEnrolmentLinkTtlSeconds,
  resolveTenantLoginOrigin,
  revokeEnrolmentLink,
  tokenHashPrefix,
  type AccountLifecycleAuditAction,
  type AccountGateSnapshot,
  type DatabaseAdapter,
  type Env,
  type EnrolmentLinkRecord,
} from '@authrim/ar-lib-core';
import { accountLifecycleAuditFromContext } from './account-lifecycle-audit';
import { adminAccountCoreAdapter } from './admin-account-storage';
import { adminActorIdFromContext } from './admin-session-end';
import { sha256Hex } from './admin-step-up-digest';
import { requireAdminStepUp } from './admin-step-up-gate';
import { recordAdminOperationAudit } from './admin-operation-audit';
import { logSanitizedError } from './admin-shared';

type AnyContext = Context<{ Bindings: Env }>;

const MAX_REASON_LENGTH = 500;
const ISSUE_KEYS = new Set(['allowAdditional', 'reason']);

const ISSUE_REFUSAL_ERRORS = new Set([
  'account_not_active',
  'user_already_has_passkey',
  'account_busy',
  'enrolment_publication_pending',
]);

/** Every answer of these routes carries a link or says something about one: never cached. */
function reply(
  c: AnyContext,
  body: unknown,
  status: 200 | 201 | 400 | 403 | 404 | 409 | 500 | 503
) {
  c.header('Cache-Control', 'no-store');
  return c.json(body, status);
}

function refusal(
  c: AnyContext,
  status: 400 | 403 | 404 | 409 | 503,
  error: string,
  description: string
) {
  return reply(c, { error, error_description: description }, status);
}

function notFound(c: AnyContext) {
  return refusal(c, 404, 'not_found', 'The requested resource was not found');
}

function auditUnavailable(c: AnyContext) {
  return refusal(
    c,
    503,
    'account_lifecycle_audit_unavailable',
    'The change cannot be audited now, so it was not made; try again'
  );
}

interface IssueRequest {
  allowAdditional: boolean;
  /** NFC-normalised and trimmed; null when none was given. */
  reason: string | null;
}

/** The request body, or the response refusing it. An empty body is `{}`. */
async function parseIssueRequest(c: AnyContext): Promise<IssueRequest | Response> {
  let raw: unknown;
  try {
    const text = await c.req.text();
    raw = text.trim() === '' ? {} : JSON.parse(text);
  } catch {
    return refusal(c, 400, 'invalid_request', 'The request body must be a JSON object');
  }
  if (!raw || typeof raw !== 'object' || Array.isArray(raw))
    return refusal(c, 400, 'invalid_request', 'The request body must be a JSON object');
  const body = raw as Record<string, unknown>;
  const unknown = Object.keys(body).find((key) => !ISSUE_KEYS.has(key));
  if (unknown !== undefined)
    return refusal(c, 400, 'invalid_request', 'The request body has an unknown field');

  if (body.allowAdditional !== undefined && typeof body.allowAdditional !== 'boolean')
    return refusal(c, 400, 'invalid_request', 'allowAdditional must be a boolean');
  const allowAdditional = body.allowAdditional === true;

  let reason: string | null = null;
  if (body.reason !== undefined) {
    if (typeof body.reason !== 'string')
      return refusal(c, 400, 'invalid_request', 'reason must be a string');
    reason = body.reason.normalize('NFC').trim();
    if ([...reason].length > MAX_REASON_LENGTH)
      return refusal(
        c,
        400,
        'invalid_request',
        `reason must be at most ${MAX_REASON_LENGTH} characters`
      );
    if (reason === '') {
      if (!allowAdditional)
        return refusal(c, 400, 'invalid_request', 'reason must not be empty when given');
      reason = null;
    }
  }
  if (allowAdditional && reason === null)
    return refusal(
      c,
      400,
      'reason_required',
      'A reason is required to add a passkey to a user who already has one'
    );
  return { allowAdditional, reason };
}

/**
 * The tenant's login page origin (where the link is opened) and the passkey's relying party id,
 * its host. Each tenant signs in on its own host or UI base URL, and the API tells tenants apart
 * by host, so the link must be on the origin the tenant's own login page uses.
 */
async function loginOrigin(
  env: Env,
  tenantId: string
): Promise<{ origin: string; rpId: string } | null> {
  try {
    const url = new URL(await resolveTenantLoginOrigin(env, tenantId));
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
    return { origin: url.origin, rpId: url.hostname };
  } catch {
    return null;
  }
}

function isAuditUnavailable(error: unknown): boolean {
  return error instanceof Error && error.message === ACCOUNT_LIFECYCLE_AUDIT_UNAVAILABLE;
}

/**
 * The environment that issues links: the deployment's stable label (the one disaster recovery and
 * replication use), else `default`.
 */
function issuerEnvironmentId(env: Env): string {
  return env.AUTHRIM_ENVIRONMENT_NAME || 'default';
}

/** Begins the audited run on the user's Core database, or null when the audit cannot start. */
async function beginRun(
  c: AnyContext,
  action: AccountLifecycleAuditAction,
  core: DatabaseAdapter,
  tenantId: string,
  userId: string,
  operationId: string,
  metadata: Record<string, unknown>
) {
  try {
    const audit = await accountLifecycleAuditFromContext(c, action, metadata);
    return await beginAccountLifecycleAudit({ audit, core, tenantId, userId, operationId });
  } catch (error) {
    if (isAuditUnavailable(error)) return null;
    throw error;
  }
}

function failureResponse(c: AnyContext, error: unknown): Response {
  if (isAuditUnavailable(error)) return auditUnavailable(c);
  if (error instanceof AuditLogDeliveryError)
    return reply(
      c,
      { error: 'server_error', error_description: 'The change was not audited' },
      500
    );
  logSanitizedError('Admin passkey enrolment link error', error);
  return reply(c, { error: 'server_error', error_description: 'The request failed' }, 500);
}

/**
 * POST /api/admin/users/:id/passkey-enrolment-links
 * Issues (or replaces) the user's enrolment link. Answers 201 `{ url, expiresAt }`.
 */
export async function adminUserPasskeyEnrolmentLinkIssueHandler(c: AnyContext) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const userId = c.req.param('id');
    if (!userId) return refusal(c, 400, 'invalid_request', 'The user id is required');

    const request = await parseIssueRequest(c);
    if (request instanceof Response) return request;

    const login = await loginOrigin(c.env, tenantId);
    if (!login)
      return refusal(c, 503, 'login_ui_unavailable', 'The login page address is not configured');
    const adminId = adminActorIdFromContext(c);
    if (!adminId) return refusal(c, 403, 'forbidden', 'An administrator is required');

    const core = await adminAccountCoreAdapter(c, tenantId, userId);
    const account = core ? await readAccountGateSnapshot(core, tenantId, userId) : null;
    if (!core || !account) return notFound(c);
    const link = await readEnrolmentLink(core, tenantId, userId);

    const stepUpBase = {
      targetTenantId: tenantId,
      targetIds: [userId],
      resourceVersion: `${link?.version ?? 0}:${await sha256Hex(account.metadataJson ?? '')}`,
    };
    const reasonDigest = request.reason === null ? null : await sha256Hex(request.reason);
    const stepUp = request.allowAdditional
      ? await requireAdminStepUp(c as unknown as Parameters<typeof requireAdminStepUp>[0], {
          operation: 'user.passkey_enrolment.issue_additional',
          alsoCovers: ['user.passkey_enrolment.issue'],
          ...stepUpBase,
          params: { allowAdditional: true, reason: reasonDigest },
        })
      : await requireAdminStepUp(c as unknown as Parameters<typeof requireAdminStepUp>[0], {
          operation: 'user.passkey_enrolment.issue',
          ...stepUpBase,
          params: { allowAdditional: false, reason: reasonDigest },
        });
    if (stepUp) return stepUp;

    const ttlSeconds = await resolveEnrolmentLinkTtlSeconds(c.env, tenantId);
    const token = generateEnrolmentToken();
    const tokenSha256 = await hashEnrolmentToken(token);
    const operationId = crypto.randomUUID();

    const run = await beginRun(
      c,
      'user.passkey_enrolment.issued',
      core,
      tenantId,
      userId,
      operationId,
      {
        allowAdditional: request.allowAdditional,
        ...(request.reason === null ? {} : { reason: request.reason }),
      }
    );
    if (!run) return auditUnavailable(c);

    let result: Awaited<ReturnType<typeof issueEnrolmentLink>>;
    try {
      result = await issueEnrolmentLink(core, {
        tenantId,
        userId,
        operationId,
        now: Date.now(),
        ttlSeconds,
        tokenSha256,
        issuedBy: adminId,
        issuerEnvironmentId: issuerEnvironmentId(c.env),
        allowAdditional: request.allowAdditional,
        ...(reasonDigest === null ? {} : { reasonHash: reasonDigest }),
        loginOrigin: login.origin,
        rpId: login.rpId,
        observed: { account, link },
        coCommit: [(gate) => run.coCommit(gate)],
      });
    } catch (error) {
      await run.abandon();
      throw error;
    }
    if (!result.ok) {
      await run.abandon();
      if (result.reason === 'not_found') return notFound(c);
      if (ISSUE_REFUSAL_ERRORS.has(result.reason))
        return refusal(c, 409, result.reason, issueRefusalDescription(result.reason));
      return refusal(c, 409, 'account_busy', issueRefusalDescription('account_busy'));
    }

    const expiresAt = new Date(result.expiresAtMs).toISOString();
    const details = {
      linkVersion: result.version,
      expiresAt,
      allowAdditional: request.allowAdditional,
      tokenHashPrefix: tokenHashPrefix(tokenSha256),
    };
    await run.finish({ taken: true, metadata: details });
    await recordAdminOperationAudit(c, {
      adminRecordCoCommitted: true,
      action: 'user.passkey_enrolment.issued',
      resourceType: 'user',
      resourceId: userId,
      metadata: details,
      endUser: { userId },
    });
    getLogger(c).module('ADMIN-USER').info('Passkey enrolment link issued', {
      action: 'passkey_enrolment_link_issued',
      userId,
      linkVersion: result.version,
    });

    return reply(c, { url: buildEnrolmentLinkUrl(login.origin, userId, token), expiresAt }, 201);
  } catch (error) {
    return failureResponse(c, error);
  }
}

function issueRefusalDescription(reason: string): string {
  switch (reason) {
    case 'account_not_active':
      return 'The account is not active';
    case 'user_already_has_passkey':
      return 'The user already has a passkey; ask for an additional passkey to add another';
    case 'enrolment_publication_pending':
      return 'The previous link was just used and is still being published; try again shortly';
    default:
      return 'The account or the link changed meanwhile; read it and try again';
  }
}

type PublicStatus = 'issued' | 'consumed' | 'revoked' | 'expired';

/**
 * The link's state as the console shows it. An issued link the account has moved on from (a
 * lifecycle transition since the issue) can no longer be used: it reads as revoked. Expiry is
 * told first, as the end-user API tells it.
 */
function publicStatus(
  link: EnrolmentLinkRecord,
  account: AccountGateSnapshot | null,
  now: number
): PublicStatus {
  if (link.status !== 'issued') return link.status;
  if (link.expiresAtMs !== null && link.expiresAtMs <= now) return 'expired';
  if (!account || !enrolmentLinkBoundToAccount(link, account)) return 'revoked';
  return 'issued';
}

/**
 * GET /api/admin/users/:id/passkey-enrolment-links/current
 * The state of the user's link; never the token, its hash or the URL.
 */
export async function adminUserPasskeyEnrolmentLinkGetHandler(c: AnyContext) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const userId = c.req.param('id');
    if (!userId) return refusal(c, 400, 'invalid_request', 'The user id is required');
    const core = await adminAccountCoreAdapter(c, tenantId, userId);
    const link = core ? await readEnrolmentLink(core, tenantId, userId) : null;
    if (!core || !link || !link.value || link.expiresAtMs === null) return notFound(c);
    const account = await readAccountGateSnapshot(core, tenantId, userId);
    return reply(
      c,
      {
        status: publicStatus(link, account, Date.now()),
        issuedAt: new Date(link.issuedAtMs).toISOString(),
        expiresAt: new Date(link.expiresAtMs).toISOString(),
        issuedBy: link.value.issuedBy,
        allowAdditional: link.value.allowAdditional,
      },
      200
    );
  } catch (error) {
    return failureResponse(c, error);
  }
}

/**
 * DELETE /api/admin/users/:id/passkey-enrolment-links/current
 * Revokes a link that has not been used. Answers 200 `{ status: 'revoked' }`, also when it was
 * already revoked.
 */
export async function adminUserPasskeyEnrolmentLinkRevokeHandler(c: AnyContext) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const userId = c.req.param('id');
    if (!userId) return refusal(c, 400, 'invalid_request', 'The user id is required');
    const core = await adminAccountCoreAdapter(c, tenantId, userId);
    const link = core ? await readEnrolmentLink(core, tenantId, userId) : null;
    if (!core || !link) return notFound(c);
    if (link.status === 'revoked') return reply(c, { status: 'revoked' }, 200);
    if (link.status === 'consumed')
      return refusal(c, 409, 'enrolment_link_used', 'The link has already been used');

    const stepUp = await requireAdminStepUp(
      c as unknown as Parameters<typeof requireAdminStepUp>[0],
      {
        operation: 'user.passkey_enrolment.revoke',
        targetTenantId: tenantId,
        targetIds: [userId],
        resourceVersion: String(link.version),
      }
    );
    if (stepUp) return stepUp;

    const operationId = crypto.randomUUID();
    const run = await beginRun(
      c,
      'user.passkey_enrolment.revoked',
      core,
      tenantId,
      userId,
      operationId,
      {}
    );
    if (!run) return auditUnavailable(c);

    let result: Awaited<ReturnType<typeof revokeEnrolmentLink>>;
    try {
      result = await revokeEnrolmentLink(core, {
        tenantId,
        userId,
        operationId,
        now: Date.now(),
        expectedVersion: link.version,
        coCommit: [(gate) => run.coCommit(gate)],
      });
    } catch (error) {
      await run.abandon();
      throw error;
    }
    if (!result.ok) {
      await run.abandon();
      if (result.reason === 'already_revoked') return reply(c, { status: 'revoked' }, 200);
      if (result.reason === 'not_found') return notFound(c);
      if (result.reason === 'enrolment_link_used')
        return refusal(c, 409, 'enrolment_link_used', 'The link has already been used');
      return refusal(
        c,
        409,
        'account_busy',
        'The account or the link changed meanwhile; read it and try again'
      );
    }

    const details = { linkVersion: result.version };
    await run.finish({ taken: true, metadata: details });
    await recordAdminOperationAudit(c, {
      adminRecordCoCommitted: true,
      action: 'user.passkey_enrolment.revoked',
      resourceType: 'user',
      resourceId: userId,
      metadata: details,
      endUser: { userId },
    });
    return reply(c, { status: 'revoked' }, 200);
  } catch (error) {
    return failureResponse(c, error);
  }
}
