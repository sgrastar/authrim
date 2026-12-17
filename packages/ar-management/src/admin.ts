import {
  archiveEquals,
  logCoverageHeaders,
  logReadCostHeaders,
  logDetailWindow,
  logPageRequest,
  blankFilter,
  inClause,
  MAX_FILTER_VALUES,
  queryValues,
} from './log-read-adapter';
import { logQueryErrorResponse } from './log-archive-query';
/**
 * Admin API Endpoints
 * User management, client management, and statistics for administrative dashboard
 */

import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { Context } from 'hono';
import type { Env, Session } from '@authrim/ar-lib-core';
import { getCanonicalAccountStatus } from './account-status';
import {
  lifecycleErrorResponse,
  transitionAccountLifecycleAudited,
} from './account-status-audited';
import { adminAccountCoreAdapter } from './admin-account-storage';
import { withdrawOAuthClientConsent } from './oauth-client-consent-withdrawal';
import {
  adminActorIdFromContext,
  startAdminSessionEndLogout,
  withAdminSessionEndLogout,
} from './admin-session-end';
import { endedSessionsOf, transitionEndingSessions, type EndedSession } from './session-end-logout';
import { getRefreshTokenRotatorStubByJti } from '@authrim/ar-lib-core/services/refresh-token-family-store';
import {
  invalidateConsentCache,
  listOAuthClientConsentsWithClients,
  getSessionStoreForNewSession,
  getChallengeStoreByChallengeId,
  getTenantIdFromContext,
  createPIIContextFromHono,
  resolveAccountDataContextFromHono,
  createAuthContextFromHono,
  createAccountAuthContextFromHono,
  generateId,
  type DatabaseAdapter,
  createErrorResponse,
  AR_ERROR_CODES,
  validateAllowedOrigins,
  getLogger,
  // Crypto utilities
  hashClientSecret,
  // Event System
  publishEvent,
  CLIENT_EVENTS,
  CONSENT_EVENTS,
  type ClientEventData,
  type ExtendedConsentEventData,
  getClient,
  // Operational Logs (for reason_detail storage)
  storeOperationalLog,
  // PII Configuration
  getOperationalLogRetentionDays,
  // Cache Invalidation (P0 KV Cache Optimization)
  invalidateTenantProfileCache,
  // Write-Through KV Cache (Phase 3)
  readResponseTextWithLimit,
  CanonicalRuntimeUserStore,
  ensureDatabaseAdapter,
  isDatabaseSource,
  LinkedIdentityRepository,
  PasskeyRepository,
  SubjectIdentifierRepository,
  getTenantMetadataContextFromHono,
  resolveTenantAssignedDatabaseSourcesFromRegistry,
  getAccountDataContextFromHono,
  resolveOtpAccountCoreDataContextByIdentifierFromHono,
  createDataTemporarilyUnavailableResponse,
  transitionAccountAuthenticationState,
  readAccountAuthenticationState,
  produceNotificationDelivery,
  NotificationQuotaExceededError,
  emailQuotaExceededResponse,
  SESSION_MAX_TTL_DEFINITION,
  type CanonicalOtpLoginUser,
} from '@authrim/ar-lib-core';
import {
  logSanitizedError,
  parseClientStringArray,
  isCharArrayLike,
  getErrorDetailsForResponse,
  toMilliseconds,
  toSeconds,
} from './admin-shared';
import {
  createAuditHotQueryUnsupportedResponse,
  fromStoredAuditTimestamp,
  getAuditHotQuerySqlSpec,
  getAuditHotQuerySupport,
  getAuditTimeRange,
  type AuditHotQueryContext,
} from './audit-hot-query';
import { isAdminOperationCoreEventRow } from './admin-operation-core-events';
import { getAuditJsonTextExpr } from './audit-sql-dialect';
import {
  attemptImmediateAccountDirectoryRemovals,
  eraseAccountPiiAfterDirectoryRemovalPrepared,
  fenceAccountDeletion,
  AccountDeletionHeldError,
  markAccountDirectoryRemovalsReady,
  prepareAccountDirectoryRemoval,
} from './account-directory-removal-producer';
import { timeManagementRequestDiagnosticOperation } from './request-diagnostics';
import { findActiveAccountLegalHold } from './account-legal-hold-guard';
import { deleteAccount, deleteAccountAuthorizationRows } from './account-deletion';
import {
  accountDeletionAcceptedBody,
  afterAccountDeletionTaken,
  accountDeletionRefusalResponse,
} from './account-deletion-http';
import { accountLifecycleAuditFromContext } from './account-lifecycle-audit';
import { prepareAccountTombstone, writeAccountTombstone } from './account-tombstone-write';
import { usesRoutedAccountStorage } from './tenant-routed-storage';
import { isInactiveAccountRouteError } from './account-route-errors';
import { CrossShardAccountExactSearchService } from './cross-shard-account-list';
import { recordAdminOperationAudit } from './admin-operation-audit';

const TOKEN_REGISTRATION_ERROR_BODY_MAX_BYTES = 64 * 1024;

function emptyAuditLogListResponse(page: number, limit: number) {
  return {
    entries: [],
    pagination: {
      page,
      limit,
      total: 0,
      totalPages: 0,
    },
  };
}

/**
 * Resolve the user's account databases for this request. Returns false when the user has no
 * account route (an unknown user); the tenant metadata database does not hold users.
 */
async function resolveAdminTargetAccount(
  c: Context<{ Bindings: Env }>,
  userId: string
): Promise<boolean> {
  try {
    await resolveAccountDataContextFromHono(c, userId);
    return true;
  } catch (error) {
    if (error instanceof Error && error.message === 'account_data_route_not_found') return false;
    throw error;
  }
}

async function findCanonicalRuntimeUser(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  userId: string,
  options?: { includeInactive?: boolean }
) {
  if (!(await resolveAdminTargetAccount(c, userId))) return null;
  const authCtx = createAccountAuthContextFromHono(c, tenantId);
  const piiCtx = createPIIContextFromHono(c, tenantId);
  return new CanonicalRuntimeUserStore({
    coreAdapter: authCtx.coreAdapter,
    piiAdapter: piiCtx.defaultPiiAdapter,
    tenantId,
  }).findById(userId, options);
}

export {
  adminStatsHandler,
  adminUsersListHandler,
  adminUserGetHandler,
  adminUserProfileHandler,
  adminUserCreateHandler,
  adminUserCreationOperationHandler,
  adminUserUpdateHandler,
  adminUserDeleteHandler,
  adminUserTotpResetHandler,
  adminUserRetryPiiHandler,
  adminUserDeletePiiHandler,
} from './admin-users';
export {
  adminUserIdentifierReplacementsHandler,
  adminUserIdentifierReplacementResumeHandler,
} from './admin-identifier-replacements';
export {
  adminClientCreateHandler,
  adminClientsListHandler,
  adminClientGetHandler,
  adminClientUpdateHandler,
  adminClientDeleteHandler,
  adminClientsBulkDeleteHandler,
  adminClientRegenerateSecretHandler,
} from './admin-clients';
export {
  serveAvatarHandler,
  adminUserAvatarUploadHandler,
  adminUserAvatarDeleteHandler,
  adminSessionsListHandler,
  adminSessionGetHandler,
  adminSessionRevokeHandler,
  adminUserRevokeAllSessionsHandler,
} from './admin-user-sessions';

function buildAuditTimestamp(timestamp: string | null | undefined): number | null {
  if (!timestamp) {
    return null;
  }
  const value = new Date(timestamp).getTime();
  return Number.isFinite(value) ? Math.floor(value / 1000) : null;
}

function getCoreAdapter(
  c: Context<{ Bindings: Env }>,
  tenantId: string = getTenantIdFromContext(c)
): DatabaseAdapter {
  return createAuthContextFromHono(c, tenantId).coreAdapter;
}

async function resolveAuditUserAnonymizedId(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  userId: string
): Promise<string | null> {
  await resolveAccountDataContextFromHono(c, userId);
  const piiCtx = createPIIContextFromHono(c, tenantId);
  const row = await piiCtx.defaultPiiAdapter.queryOne<{ anonymized_user_id: string }>(
    "SELECT anonymized_user_id FROM pii_erasure_tombstones WHERE tenant_id = ? AND erasure_kind = 'anonymization_map' AND record_id = ?",
    [tenantId, userId],
    { consistencyClass: 'primary_required' }
  );
  return row?.anonymized_user_id ?? null;
}

/** Anonymized IDs looked up per statement (D1 binds at most 100 parameters). */
const AUDIT_USER_ID_MAP_CHUNK = 50;

/**
 * The users the anonymized IDs of audit entries stand for, from user_anonymization_map. Each
 * account's mapping is in its own PII store, so the lookup goes to every PII store of the tenant.
 * An ID whose mapping is gone (the user was deleted or anonymized) or cannot be read stays
 * unresolved, and the entry is listed without a user.
 */
async function resolveAuditUserIdMap(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  anonymizedUserIds: string[]
): Promise<Map<string, string>> {
  if (anonymizedUserIds.length === 0) {
    return new Map();
  }

  // The request's own account store (a list filtered by user), then all of the tenant's.
  const stores: DatabaseAdapter[] = getAccountDataContextFromHono(c)
    ? [createPIIContextFromHono(c, tenantId).defaultPiiAdapter]
    : [];
  try {
    stores.push(
      ...(
        await resolveTenantAssignedDatabaseSourcesFromRegistry(c.env, {
          tenantId,
          role: 'tenant_pii',
          dataRole: 'tenant_pii',
        })
      ).map((store) => ensureDatabaseAdapter(store.source, 'audit-user-map'))
    );
  } catch (error) {
    getLogger(c)
      .module('ADMIN')
      .warn('Audit entries listed without some users: the PII stores could not be resolved', {
        errorType: error instanceof Error ? error.name : 'Unknown',
      });
  }

  const chunks: string[][] = [];
  for (let index = 0; index < anonymizedUserIds.length; index += AUDIT_USER_ID_MAP_CHUNK) {
    chunks.push(anonymizedUserIds.slice(index, index + AUDIT_USER_ID_MAP_CHUNK));
  }
  const results = await Promise.allSettled(
    stores.flatMap((store) =>
      chunks.map((chunk) =>
        store.query<{ anonymized_user_id: string; user_id: string }>(
          `SELECT anonymized_user_id, user_id
             FROM pii_erasure_tombstones
            WHERE tenant_id = ? AND erasure_kind = 'anonymization_map'
              AND anonymized_user_id IN (${chunk.map(() => '?').join(', ')})`,
          [tenantId, ...chunk],
          { consistencyClass: 'primary_required' }
        )
      )
    )
  );
  const userIds = new Map<string, string>();
  for (const result of results) {
    if (result.status === 'rejected') {
      getLogger(c)
        .module('ADMIN')
        .warn('Audit entries listed without users: a PII store could not be read', {
          errorType: result.reason instanceof Error ? result.reason.name : 'Unknown',
        });
      continue;
    }
    for (const row of result.value) userIds.set(row.anonymized_user_id, row.user_id);
  }
  return userIds;
}

function buildAuditResourceFilter(
  context: AuditHotQueryContext,
  resourceType?: string | null,
  resourceId?: string | null
): { clause: string; params: string[] } {
  if (context.mode === 'legacy') {
    const conditions: string[] = [];
    const params: string[] = [];
    if (resourceType) {
      conditions.push('resource_type = ?');
      params.push(resourceType);
    }
    if (resourceId) {
      conditions.push('resource_id = ?');
      params.push(resourceId);
    }
    return {
      clause: conditions.length > 0 ? ` AND ${conditions.join(' AND ')}` : '',
      params,
    };
  }

  const { detailsColumn } = getAuditHotQuerySqlSpec(context);
  const resourceTypeExpr = getAuditJsonTextExpr(detailsColumn, 'resourceType', context.dialect);
  const legacyResourceTypeExpr = getAuditJsonTextExpr(
    detailsColumn,
    'resource_type',
    context.dialect
  );
  const resourceIdExpr = getAuditJsonTextExpr(detailsColumn, 'resourceId', context.dialect);
  const legacyResourceIdExpr = getAuditJsonTextExpr(detailsColumn, 'resource_id', context.dialect);

  const conditions: string[] = [];
  const params: string[] = [];

  if (resourceType) {
    conditions.push(`(${resourceTypeExpr} = ? OR ${legacyResourceTypeExpr} = ?)`);
    params.push(resourceType, resourceType);
  }

  if (resourceId) {
    conditions.push(`(${resourceIdExpr} = ? OR ${legacyResourceIdExpr} = ?)`);
    params.push(resourceId, resourceId);
  }

  return {
    clause: conditions.length > 0 ? ` AND ${conditions.join(' AND ')}` : '',
    params,
  };
}

// =============================================================================
// User Suspend/Lock API
// =============================================================================

/**
 * Pre-defined reason codes for suspend operations
 * These codes are stored in audit logs (not free-form text)
 */
const SUSPEND_REASON_CODES = new Set([
  'policy_violation',
  'security_incident',
  'account_abuse',
  'payment_issue',
  'user_request',
  'admin_action',
  'investigation',
  'compliance',
  'other',
]);

/**
 * Pre-defined reason codes for lock operations
 */
const LOCK_REASON_CODES = new Set([
  'brute_force',
  'suspicious_activity',
  'compromised_credentials',
  'security_incident',
  'admin_action',
  'investigation',
  'compliance',
  'other',
]);

/**
 * POST /api/admin/users/:id/suspend
 * Suspend a user account with reason code
 *
 * Security:
 * - RBAC: ar_tenant_admin or higher
 * - Tenant isolation: operation scoped to tenant
 * - Audit: reason_code logged (not reason_detail for privacy)
 *
 * Side effects:
 * - User status set to 'suspended'
 * - Optional: revoke all tokens and sessions
 * - Audit log entry created
 */
export async function adminUserSuspendHandler(c: Context<{ Bindings: Env }>) {
  // The request time, taken when received (before any wait) and kept across retries: request
  // order is judged on it, never on the version Core runs the change at.
  const requestedAtMs = Date.now();
  const log = getLogger(c).module('ADMIN-USER');
  const tenantId = getTenantIdFromContext(c);
  const userId = c.req.param('id')!;

  if (!userId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  try {
    const body = await c.req.json<{
      reason_code: string;
      reason_detail?: string;
      duration_hours?: number;
      revoke_tokens?: boolean;
      revoke_sessions?: boolean;
      notify_user?: boolean;
    }>();

    // Validate reason_code
    if (!body.reason_code || !SUSPEND_REASON_CODES.has(body.reason_code)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'reason_code',
          reason: `Must be one of: ${Array.from(SUSPEND_REASON_CODES).join(', ')}`,
        },
      });
    }

    // Validate duration_hours if provided
    if (body.duration_hours !== undefined) {
      if (body.duration_hours < 1 || body.duration_hours > 8760) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
          variables: { field: 'duration_hours', reason: 'Must be between 1 and 8760' },
        });
      }
    }

    const accountAdapter = await adminAccountCoreAdapter(c, tenantId, userId);
    if (!accountAdapter) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);

    const user = await getCanonicalAccountStatus(accountAdapter, tenantId, userId);

    if (!user) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const previousStatus = user.status ?? 'active';
    const lifecycleVersionMs = requestedAtMs;
    const nowTs = Math.floor(lifecycleVersionMs / 1000);
    // Whole seconds, rounded up (a fractional duration never stores a fractional deadline, and the
    // suspension is never shorter than asked). The response reports this same stored value.
    const expiresAt = body.duration_hours ? nowTs + Math.ceil(body.duration_hours * 3600) : null;

    const lifecycleOperationId = crypto.randomUUID();
    // Sessions this transition ended: their relying parties are told after the response, also
    // when a later step fails or the account turns out superseded.
    const ended: EndedSession[] = [];
    let lifecycle: Awaited<ReturnType<typeof transitionAccountLifecycleAudited>>;
    try {
      lifecycle = await transitionAccountLifecycleAudited(c, 'user.suspended', accountAdapter, {
        intentMetadata: { reason_code: body.reason_code, previous_status: previousStatus },
        tenantId,
        userId,
        lifecycle: 'suspended',
        status: 'suspended',
        metadataPatch: {
          suspended_at: nowTs,
          suspended_until: expiresAt,
        },
        versionMs: lifecycleVersionMs,
        operationId: lifecycleOperationId,
        revokeSessions: true,
        onSessionsEnded: (sessionIds) => ended.push(...endedSessionsOf(userId, sessionIds)),
      });
    } finally {
      await startAdminSessionEndLogout(c, {
        tenantId,
        sessions: ended,
        trigger: {
          action: 'user.suspend',
          operationId: lifecycleOperationId,
          actorId: adminActorIdFromContext(c),
        },
        log,
      });
    }
    if (lifecycle === 'superseded') {
      // Another status change of a newer (or the same) version got there first.
      return c.json(
        {
          error: 'lifecycle_conflict',
          error_description: 'The account status changed meanwhile; read it and try again',
        },
        409
      );
    }

    // AccountAuthState DO already rejects new authentication and advances the user session
    // revocation epoch. Token introspection also retains its status-based invalidation check.
    // The flags remain API-compatible indicators; -1 means the account-wide controls apply.
    const revokedTokens = body.revoke_tokens !== false ? -1 : 0; // -1 indicates implicit revocation via status
    const revokedSessions = body.revoke_sessions !== false ? -1 : 0;

    // The admin record (intent and outcome, reason_code only) committed with the change; here
    // the user's history only (reason_code only, not reason_detail).
    await recordAdminOperationAudit(c, {
      adminRecordCoCommitted: true,
      action: 'user.suspended',
      resourceType: 'user',
      resourceId: userId,
      metadata: {
        reason_code: body.reason_code,
        previous_status: previousStatus,
        duration_hours: body.duration_hours,
        revoked_tokens: revokedTokens,
        revoked_sessions: revokedSessions,
      },
      endUser: { userId: userId, action: 'user.suspend' },
    });

    // Store reason_detail to operational_logs if provided (encrypted, short retention)
    if (body.reason_detail) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const adminAuth = (c as any).get('adminAuth') as { userId: string } | undefined;
        const actorId = adminAuth?.userId ?? 'unknown';
        const requestId = c.req.header('X-Request-ID');

        // Get retention days from tenant config (default: 90)
        const retentionDays = await getOperationalLogRetentionDays(
          c.env.AUTHRIM_CONFIG,
          tenantId,
          c.env.SETTINGS
        );

        await storeOperationalLog(c.env, {
          tenantId,
          subjectType: 'user',
          subjectId: userId,
          actorId,
          action: 'user.suspend',
          reasonDetail: body.reason_detail,
          requestId,
          retentionDays,
        });
      } catch (opLogError) {
        // Non-blocking: log error but don't fail the main operation
        log.warn('Failed to store operational log for suspend', { userId }, opLogError as Error);
      }
    }

    log.info('User suspended', {
      action: 'user_suspend',
      userId,
      reasonCode: body.reason_code,
      previousStatus,
      revokedTokens,
      revokedSessions,
    });

    return c.json({
      user_id: userId,
      status: 'suspended',
      previous_status: previousStatus,
      effective_at: new Date(nowTs * 1000).toISOString(),
      ...(expiresAt && { expires_at: new Date(expiresAt * 1000).toISOString() }),
      reason_code: body.reason_code,
      revoked: {
        tokens: revokedTokens,
        sessions: revokedSessions,
      },
    });
  } catch (error) {
    const refused = lifecycleErrorResponse(c, error);
    if (refused) return refused;
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin suspend user error', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * POST /api/admin/users/:id/lock
 * Lock a user account (more severe than suspend)
 *
 * Security:
 * - RBAC: ar_tenant_admin or higher
 * - Tenant isolation: operation scoped to tenant
 * - Audit: reason_code logged (not reason_detail for privacy)
 *
 * Side effects:
 * - User status set to 'locked'
 * - Optional: revoke all tokens and sessions
 * - Audit log entry created
 * - Lock is more severe: blocks new logins and API access
 */
export async function adminUserLockHandler(c: Context<{ Bindings: Env }>) {
  // The request time, taken when received (before any wait) and kept across retries: request
  // order is judged on it, never on the version Core runs the change at.
  const requestedAtMs = Date.now();
  const log = getLogger(c).module('ADMIN-USER');
  const tenantId = getTenantIdFromContext(c);
  const userId = c.req.param('id')!;

  if (!userId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  try {
    const body = await c.req.json<{
      reason_code: string;
      reason_detail?: string;
      unlock_at?: string;
      revoke_tokens?: boolean;
      revoke_sessions?: boolean;
    }>();

    // Validate reason_code
    if (!body.reason_code || !LOCK_REASON_CODES.has(body.reason_code)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'reason_code',
          reason: `Must be one of: ${Array.from(LOCK_REASON_CODES).join(', ')}`,
        },
      });
    }

    // Validate unlock_at if provided
    let unlockAtTs: number | null = null;
    if (body.unlock_at) {
      const unlockDate = new Date(body.unlock_at);
      if (isNaN(unlockDate.getTime())) {
        return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
          variables: { field: 'unlock_at', reason: 'Must be valid ISO 8601 datetime' },
        });
      }
      // Whole seconds, rounded up: the lock never ends before the time asked.
      unlockAtTs = Math.ceil(unlockDate.getTime() / 1000);
    }

    const accountAdapter = await adminAccountCoreAdapter(c, tenantId, userId);
    if (!accountAdapter) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);

    const user = await getCanonicalAccountStatus(accountAdapter, tenantId, userId);

    if (!user) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const previousStatus = user.status ?? 'active';
    const lifecycleVersionMs = requestedAtMs;
    const nowTs = Math.floor(lifecycleVersionMs / 1000);

    const lifecycleOperationId = crypto.randomUUID();
    // Sessions this transition ended: their relying parties are told after the response, also
    // when a later step fails or the account turns out superseded.
    const ended: EndedSession[] = [];
    let lifecycle: Awaited<ReturnType<typeof transitionAccountLifecycleAudited>>;
    try {
      lifecycle = await transitionAccountLifecycleAudited(c, 'user.locked', accountAdapter, {
        intentMetadata: { reason_code: body.reason_code, previous_status: previousStatus },
        tenantId,
        userId,
        lifecycle: 'locked',
        status: 'locked',
        metadataPatch: {
          locked_at: nowTs,
          locked_until: unlockAtTs,
        },
        versionMs: lifecycleVersionMs,
        operationId: lifecycleOperationId,
        revokeSessions: true,
        onSessionsEnded: (sessionIds) => ended.push(...endedSessionsOf(userId, sessionIds)),
      });
    } finally {
      await startAdminSessionEndLogout(c, {
        tenantId,
        sessions: ended,
        trigger: {
          action: 'user.lock',
          operationId: lifecycleOperationId,
          actorId: adminActorIdFromContext(c),
        },
        log,
      });
    }
    if (lifecycle === 'superseded') {
      // Another status change of a newer (or the same) version got there first.
      return c.json(
        {
          error: 'lifecycle_conflict',
          error_description: 'The account status changed meanwhile; read it and try again',
        },
        409
      );
    }

    // Same account-wide DO session revocation and token status invalidation as suspension.
    const revokedTokens = body.revoke_tokens !== false ? -1 : 0; // -1 indicates implicit revocation via status
    const revokedSessions = body.revoke_sessions !== false ? -1 : 0;

    // The admin record (intent and outcome, reason_code only) committed with the change; here
    // the user's history only (reason_code only, not reason_detail).
    await recordAdminOperationAudit(c, {
      adminRecordCoCommitted: true,
      action: 'user.locked',
      resourceType: 'user',
      resourceId: userId,
      metadata: {
        reason_code: body.reason_code,
        previous_status: previousStatus,
        unlock_at: body.unlock_at,
        revoked_tokens: revokedTokens,
        revoked_sessions: revokedSessions,
      },
      endUser: { userId: userId, action: 'user.lock' },
    });

    // Store reason_detail to operational_logs if provided (encrypted, short retention)
    if (body.reason_detail) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const adminAuth = (c as any).get('adminAuth') as { userId: string } | undefined;
        const actorId = adminAuth?.userId ?? 'unknown';
        const requestId = c.req.header('X-Request-ID');

        // Get retention days from tenant config (default: 90)
        const retentionDays = await getOperationalLogRetentionDays(
          c.env.AUTHRIM_CONFIG,
          tenantId,
          c.env.SETTINGS
        );

        await storeOperationalLog(c.env, {
          tenantId,
          subjectType: 'user',
          subjectId: userId,
          actorId,
          action: 'user.lock',
          reasonDetail: body.reason_detail,
          requestId,
          retentionDays,
        });
      } catch (opLogError) {
        // Non-blocking: log error but don't fail the main operation
        log.warn('Failed to store operational log for lock', { userId }, opLogError as Error);
      }
    }

    log.info('User locked', {
      action: 'user_lock',
      userId,
      reasonCode: body.reason_code,
      previousStatus,
      revokedTokens,
      revokedSessions,
    });

    return c.json({
      user_id: userId,
      status: 'locked',
      previous_status: previousStatus,
      effective_at: new Date(nowTs * 1000).toISOString(),
      ...(unlockAtTs && { unlock_at: new Date(unlockAtTs * 1000).toISOString() }),
      reason_code: body.reason_code,
      revoked: {
        tokens: revokedTokens,
        sessions: revokedSessions,
      },
    });
  } catch (error) {
    const refused = lifecycleErrorResponse(c, error);
    if (refused) return refused;
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin lock user error', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// =============================================================================
// User Activate (Restore from Suspended/Locked)
// =============================================================================

/**
 * Pre-defined reason codes for activate operations
 */
const ACTIVATE_REASON_CODES = new Set([
  'investigation_cleared', // Security investigation completed, no issues found
  'suspension_expired', // Suspension period ended
  'appeal_approved', // User appeal was approved
  'admin_action', // Admin decided to restore
  'false_positive', // Initial action was a false positive
  'compliance_cleared', // Compliance issue resolved
  'other',
]);

/**
 * POST /api/admin/users/:id/activate
 * Activate (restore) a suspended or locked user account
 *
 * Security:
 * - RBAC: ar_tenant_admin or higher
 * - Tenant isolation: operation scoped to tenant
 * - Audit: reason_code logged (not reason_detail for privacy)
 *
 * Side effects:
 * - User status set to 'active'
 * - Clears suspended_at, suspended_until, locked_at, locked_until
 * - Audit log entry created
 */
export async function adminUserActivateHandler(c: Context<{ Bindings: Env }>) {
  // The request time, taken when received (before any wait) and kept across retries: request
  // order is judged on it, never on the version Core runs the change at.
  const requestedAtMs = Date.now();
  const log = getLogger(c).module('ADMIN-USER');
  const tenantId = getTenantIdFromContext(c);
  const userId = c.req.param('id')!;

  if (!userId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  try {
    const body = await c.req.json<{
      reason_code: string;
      reason_detail?: string;
      notify_user?: boolean;
    }>();

    // Validate reason_code
    if (!body.reason_code || !ACTIVATE_REASON_CODES.has(body.reason_code)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'reason_code',
          reason: `Must be one of: ${Array.from(ACTIVATE_REASON_CODES).join(', ')}`,
        },
      });
    }

    const accountAdapter = await adminAccountCoreAdapter(c, tenantId, userId);
    if (!accountAdapter) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);

    // Get current user state (verify tenant ownership)
    const user = await getCanonicalAccountStatus(accountAdapter, tenantId, userId);

    if (!user) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // A deleted account, or one being deleted, is never activated (whatever its status says).
    const authenticationLifecycle = (await readAccountAuthenticationState(c.env, tenantId, userId))
      .lifecycle;
    if (
      ['deleting', 'deleted'].includes(user.lifecycle_state) ||
      authenticationLifecycle === 'deleting' ||
      authenticationLifecycle === 'deleted'
    ) {
      return c.json(
        { error: 'invalid_request', error_description: 'Cannot activate a deleted user' },
        400
      );
    }
    // Already active: the service settles the authentication state from Core and answers
    // success (a repeated activation converges; a retry repairs a follower left behind).
    // Check if user is deleted (cannot activate deleted users)
    if (user.status === 'deleted') {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Cannot activate a deleted user',
        },
        400
      );
    }

    const previousStatus = user.status;
    const lifecycleVersionMs = requestedAtMs;
    const lifecycleOperationId = crypto.randomUUID();
    const nowTs = Math.floor(lifecycleVersionMs / 1000);

    // Sessions ended on the way (settling a denial Core held before this resume): their relying
    // parties are told after the response, also when a later step fails.
    const ended: EndedSession[] = [];
    let lifecycle: Awaited<ReturnType<typeof transitionAccountLifecycleAudited>>;
    try {
      lifecycle = await transitionAccountLifecycleAudited(c, 'user.activated', accountAdapter, {
        intentMetadata: { reason_code: body.reason_code, previous_status: previousStatus },
        tenantId,
        userId,
        lifecycle: 'active',
        status: 'active',
        metadataPatch: {
          suspended_at: null,
          suspended_until: null,
          locked_at: null,
          locked_until: null,
        },
        versionMs: lifecycleVersionMs,
        operationId: lifecycleOperationId,
        revokeSessions: false,
        onSessionsEnded: (sessionIds) => ended.push(...endedSessionsOf(userId, sessionIds)),
      });
    } finally {
      await startAdminSessionEndLogout(c, {
        tenantId,
        sessions: ended,
        trigger: {
          action: 'user.activate',
          operationId: lifecycleOperationId,
          actorId: adminActorIdFromContext(c),
        },
        log,
      });
    }
    if (lifecycle === 'superseded') {
      // Another status change of a newer (or the same) version got there first.
      return c.json(
        {
          error: 'lifecycle_conflict',
          error_description: 'The account status changed meanwhile; read it and try again',
        },
        409
      );
    }

    // The admin record (intent and outcome, reason_code only) committed with the change; here
    // the user's history only (reason_code only, not reason_detail).
    await recordAdminOperationAudit(c, {
      adminRecordCoCommitted: true,
      action: 'user.activated',
      resourceType: 'user',
      resourceId: userId,
      metadata: {
        reason_code: body.reason_code,
        previous_status: previousStatus,
      },
      endUser: { userId: userId, action: 'user.activate' },
    });

    // Store reason_detail to operational_logs if provided (encrypted, short retention)
    if (body.reason_detail) {
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const adminAuth = (c as any).get('adminAuth') as { userId: string } | undefined;
        const actorId = adminAuth?.userId ?? 'unknown';
        const requestId = c.req.header('X-Request-ID');

        // Get retention days from tenant config (default: 90)
        const retentionDays = await getOperationalLogRetentionDays(
          c.env.AUTHRIM_CONFIG,
          tenantId,
          c.env.SETTINGS
        );

        await storeOperationalLog(c.env, {
          tenantId,
          subjectType: 'user',
          subjectId: userId,
          actorId,
          action: 'user.activate',
          reasonDetail: body.reason_detail,
          requestId,
          retentionDays,
        });
      } catch (opLogError) {
        // Non-blocking: log error but don't fail the main operation
        log.warn('Failed to store operational log for activate', { userId }, opLogError as Error);
      }
    }

    log.info('User activated', {
      action: 'user_activate',
      userId,
      reasonCode: body.reason_code,
      previousStatus,
    });

    return c.json({
      user_id: userId,
      status: 'active',
      previous_status: previousStatus,
      effective_at: new Date(nowTs * 1000).toISOString(),
      reason_code: body.reason_code,
    });
  } catch (error) {
    const refused = lifecycleErrorResponse(c, error);
    if (refused) return refused;
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin activate user error', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// =============================================================================
// Phase 2: User Anonymize (GDPR Article 17 - Right to Erasure)
// =============================================================================

/**
 * Anonymization reason codes
 */
const ANONYMIZE_REASON_CODES = new Set([
  'gdpr_article_17', // GDPR right to erasure
  'user_request', // User requested deletion
  'data_retention', // Data retention policy
  'legal_requirement', // Legal/regulatory requirement
  'consent_withdrawn', // Consent withdrawn
]);

/** The databases an anonymization erases a user from (a tenant without routed accounts). */
interface AnonymizationTarget {
  core: DatabaseAdapter;
  pii: DatabaseAdapter;
}

/** The user's id hash the anonymization's audits and response name it by (not reversible). */
async function anonymizedRef(tenantId: string, id: string): Promise<string> {
  const hashBuffer = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(id + tenantId));
  return Array.from(new Uint8Array(hashBuffer))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function anonymizeRouteAdapter(env: Env, bindingRef: string, partition: 'core' | 'pii') {
  const source = (env as unknown as Record<string, unknown>)[bindingRef];
  if (!isDatabaseSource(source)) throw new Error('admin_anonymize_account_binding_unavailable');
  return ensureDatabaseAdapter(source, `admin-anonymize-${partition}`);
}

/**
 * A routed account's anonymization: the shared deletion runner with kind `anonymize`
 * (account-deletion.ts; spec S6 PR 2a §7). The account is found in any lifecycle (a deletion
 * under way, or one a restore brought back, is adopted); eligibility is the runner's. Completed →
 * 200, accepted → 202 `{status, deletion_id, user_id_hash}`, refusals → 409.
 */
async function anonymizeRoutedAccount(
  c: Context<{ Bindings: Env }>,
  input: { tenantId: string; userId: string; reasonCode: string; requestedAtMs: number }
) {
  const { tenantId, userId, reasonCode } = input;
  const routes = await new CrossShardAccountExactSearchService(c.env).find({
    tenantId,
    identifier: userId,
    purpose: 'account_delete',
  });
  if (routes.length === 0) return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
  if (routes.length !== 1 || routes[0].legacyUserId !== userId) {
    throw new Error('admin_anonymize_account_route_invalid');
  }
  const core = anonymizeRouteAdapter(c.env, routes[0].coreBindingRef, 'core');
  const pii = anonymizeRouteAdapter(c.env, routes[0].piiBindingRef, 'pii');
  // The address is read while it is still there (none once a deletion erased it).
  const user = await new CanonicalRuntimeUserStore({
    coreAdapter: core,
    piiAdapter: pii,
    tenantId,
  }).findById(userId, { includeInactive: true });
  const userIdHash = await anonymizedRef(tenantId, userId);
  const adminAuth = (c as unknown as { get(key: string): unknown }).get('adminAuth') as
    | { adminId?: string; userId?: string }
    | undefined;
  const result = await deleteAccount(c.env, {
    tenantId,
    userId,
    core,
    pii,
    kind: 'anonymize',
    source: 'admin_user_anonymize',
    email: user?.email,
    tombstone: {
      deletedBy: adminAuth?.adminId ?? adminAuth?.userId ?? 'unknown',
      reason: reasonCode,
      metadata: {
        source: 'admin_user_anonymize',
        request_confirmed: true,
        user_id_hash: userIdHash,
      },
    },
    actor: (await accountLifecycleAuditFromContext(c, 'user.anonymized')).actor,
    // The acceptance's record is this request's admin record (see below): its reason and the
    // pseudonym the user is named by elsewhere.
    auditMetadata: { reason_code: reasonCode, user_id_hash: userIdHash },
    requestedAtMs: input.requestedAtMs,
    newRequest: true,
    // Each logout names the user by the hash only, as the anonymization's own audit does.
    logoutTrigger: {
      action: 'user.anonymized',
      actorId: adminActorIdFromContext(c),
      auditUserId: userIdHash,
    },
  });
  const refused = accountDeletionRefusalResponse(c, result);
  if (refused) return refused;
  // Taken: from here on nothing turns the answer into a 500 (afterAccountDeletionTaken). The
  // tombstone may be unreadable (its store down after acceptance): the dates fall back to now +
  // the retention.
  const tombstone = await afterAccountDeletionTaken(c, 'anonymize_tombstone_read', () =>
    pii.queryOne<{
      record_id: string;
      deleted_at: number | string | null;
      retention_until: number | string | null;
    }>(
      `SELECT record_id, deleted_at, retention_until FROM pii_erasure_tombstones
        WHERE tenant_id = ? AND erasure_kind = 'tombstone' AND record_id = ?`,
      [tenantId, userId]
    )
  );
  const nowMs = Date.now();
  const deletedAtMs = tombstone?.deleted_at != null ? Number(tombstone.deleted_at) : nowMs;
  const retentionUntilMs =
    tombstone?.retention_until != null
      ? Number(tombstone.retention_until)
      : deletedAtMs + result.retentionDays * 24 * 60 * 60 * 1000;
  const tombstoneIdHash = tombstone ? await anonymizedRef(tenantId, tombstone.record_id) : null;
  // Admin audit record only, by user_id_hash: no user is named any more. Best effort after
  // acceptance: the authoritative record is the `user.anonymized` lifecycle audit co-committed
  // with the acceptance. When that record is this request's (it names this administrator), it is
  // the request's one admin record and nothing more is written (no user history entry is kept for
  // an anonymization); a request that adopted an anonymization already accepted gets its own.
  if (!result.acceptanceAudited)
    await afterAccountDeletionTaken(c, 'anonymize_admin_audit', () =>
      recordAdminOperationAudit(c, {
        action: 'user.anonymized',
        resourceType: 'user',
        resourceId: userIdHash,
        metadata: {
          reason_code: reasonCode,
          tombstone_id: tombstoneIdHash,
          retention_until: new Date(retentionUntilMs).toISOString(),
          deletion_id: result.deletionId,
          deletion_status: result.outcome,
        },
      })
    );
  getLogger(c).module('ADMIN-USER').info('User anonymized', {
    action: 'user_anonymize',
    userIdHash,
    reasonCode,
    tombstoneIdHash,
    deletionStatus: result.outcome,
  });
  if (result.outcome === 'accepted') {
    return c.json(accountDeletionAcceptedBody(result, { user_id_hash: userIdHash }), 202);
  }
  return c.json({
    success: true,
    user_id_hash: userIdHash,
    ...(tombstone ? { tombstone_id: tombstone.record_id } : {}),
    reason_code: reasonCode,
    deleted_at: new Date(deletedAtMs).toISOString(),
    retention_until: new Date(retentionUntilMs).toISOString(),
    message: 'User data has been permanently deleted',
  });
}

/**
 * POST /api/admin/users/:id/anonymize
 * Anonymize (delete) user data per GDPR Article 17
 *
 * This is an irreversible operation that:
 * 1. Deletes all PII from PII database
 * 2. Updates core database status to 'deleted'
 * 3. Creates a tombstone record (deletion proof without PII)
 * 4. Revokes all tokens and sessions
 * 5. Writes audit log with hashed user ID only
 *
 * Security:
 * - Requires Idempotency-Key header (recommended)
 * - Checks for legal hold before proceeding
 * - Tenant isolation enforced
 */
export async function adminUserAnonymizeHandler(c: Context<{ Bindings: Env }>) {
  // The request time, before anything else (request order; spec S6 PR 2a §7).
  const requestedAtMs = Date.now();
  const log = getLogger(c).module('ADMIN-USER');
  const tenantId = getTenantIdFromContext(c);
  const userId = c.req.param('id')!;

  if (!userId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  try {
    const body = await c.req.json<{
      reason_code: string;
      confirm: boolean;
    }>();

    // Validate reason_code
    if (!body.reason_code || !ANONYMIZE_REASON_CODES.has(body.reason_code)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'reason_code',
          reason: `Must be one of: ${Array.from(ANONYMIZE_REASON_CODES).join(', ')}`,
        },
      });
    }

    // Require explicit confirmation
    if (body.confirm !== true) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
        variables: { field: 'confirm', reason: 'Must be true to confirm irreversible deletion' },
      });
    }

    if (usesRoutedAccountStorage(getTenantMetadataContextFromHono(c))) {
      return await anonymizeRoutedAccount(c, {
        tenantId,
        userId,
        reasonCode: body.reason_code,
        requestedAtMs,
      });
    }
    // A tenant without routed accounts (no Lookup directory, no deletion runner): its default
    // databases, as the administrator's non-routed delete keeps them (spec §9). NOT the shared
    // deletion contract: no permanent identifier ban and no identifier-value erasure run here,
    // and there is no stored plan or recovery. Those need the account directory and the
    // identifier stores of a routed tenant, which a single-database tenant does not have; do not
    // read this branch as equivalent to the routed one.
    const target: AnonymizationTarget = {
      core: createAuthContextFromHono(c, tenantId).coreAdapter,
      pii: createPIIContextFromHono(c, tenantId).defaultPiiAdapter,
    };
    const nowTs = Math.floor(Date.now() / 1000);

    const runtimeUsers = new CanonicalRuntimeUserStore({
      coreAdapter: target.core,
      piiAdapter: target.pii,
      tenantId,
    });
    const user = await runtimeUsers.findById(userId, { includeInactive: true });

    if (!user) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    // Check if already anonymized
    if (!user.active && user.lifecycle_state === 'deleted') {
      return c.json({
        user_id: userId,
        already_anonymized: true,
        message: 'User has already been anonymized',
      });
    }

    const legalHold = await findActiveAccountLegalHold(target.core, tenantId, userId);

    if (legalHold) {
      return c.json(
        {
          error: 'legal_hold_active',
          error_description: 'User is under legal hold and cannot be anonymized',
          hold_id: legalHold.holdId,
        },
        409
      );
    }

    // Generate user ID hash for audit trail (no way to recover original ID)
    const userIdHash = await anonymizedRef(tenantId, userId);

    // Get admin actor ID
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const adminAuth = (c as any).get('adminAuth') as
      | { adminId?: string; userId?: string }
      | undefined;
    const deletedBy = adminAuth?.adminId ?? adminAuth?.userId ?? 'unknown';
    // Decided before the deletion changes anything: the email's keyed fingerprint (taken while
    // the address is still there) and the tenant's retention for the record.
    const tombstoneInput = await prepareAccountTombstone(c.env, { tenantId, email: user.email });
    // Milliseconds, as tombstones keep it.
    let retentionUntil = nowTs * 1000 + tombstoneInput.retentionDays * 24 * 60 * 60 * 1000;
    let tombstoneId: string | null = null;

    // The sessions the anonymization ends: their relying parties are told after the response (each
    // logout token carries the sub recorded with its session-client, not one read from the account
    // being removed), also when a later step fails. Its audits name the user by the hash only.
    const deletingOperationId = crypto.randomUUID();
    await withAdminSessionEndLogout(
      c,
      {
        tenantId,
        trigger: {
          action: 'user.anonymized',
          operationId: deletingOperationId,
          actorId: adminActorIdFromContext(c),
          auditUserId: userIdHash,
        },
      },
      async (ended) => {
        const deletingVersionMs = Date.now();
        await transitionEndingSessions(c.env, ended, {
          tenantId,
          userId,
          lifecycle: 'deleting',
          sourceVersionMs: deletingVersionMs,
          operationId: deletingOperationId,
        });

        const directoryRemovals = await prepareAccountDirectoryRemoval(c.env, {
          tenantId,
          userId,
          core: target.core,
          pii: target.pii,
        });
        // Holds fenced off before anything is erased (see fenceAccountDeletion).
        await fenceAccountDeletion(target.core, { tenantId, userId });

        {
          const tombstone = await writeAccountTombstone(target.pii, {
            tenantId,
            userId,
            prepared: tombstoneInput,
            deletedBy,
            reason: body.reason_code,
            metadata: {
              source: 'admin_user_anonymize',
              request_confirmed: true,
              user_id_hash: userIdHash,
            },
          });
          tombstoneId = tombstone.id;
          retentionUntil = tombstone.retention_until;
          await eraseAccountPiiAfterDirectoryRemovalPrepared(
            target.pii,
            { tenantId, userId, core: target.core },
            nowTs
          );
          await new LinkedIdentityRepository(target.pii).deleteByUserId(
            tenantId,
            userId,
            target.pii
          );
          await new SubjectIdentifierRepository(target.pii).deleteByUserId(
            tenantId,
            userId,
            target.pii
          );
        }

        const sessions = await target.core.query<{ id: string }>(
          'SELECT * FROM sessions WHERE tenant_id = ? AND user_id = ?',
          [tenantId, userId]
        );
        await samlDrAll(
          sessions.map((session) =>
            target.core.execute(
              'DELETE FROM session_clients WHERE tenant_id = ? AND session_id = ?',
              [tenantId, session.id]
            )
          )
        );

        await samlDrAll([
          target.core.execute('DELETE FROM sessions WHERE tenant_id = ? AND user_id = ?', [
            tenantId,
            userId,
          ]),
          new PasskeyRepository(target.core, tenantId).deleteByUserId(userId),
          // Direct role assignments and every group membership row of the subject.
          deleteAccountAuthorizationRows(target.core, { tenantId, userId }, c.env.REBAC_CACHE),
        ]);

        await runtimeUsers.deleteUser(userId);
        await transitionEndingSessions(c.env, ended, {
          tenantId,
          userId,
          lifecycle: 'deleted',
          sourceVersionMs: Math.max(Date.now(), deletingVersionMs + 1),
          operationId: crypto.randomUUID(),
        });
        await markAccountDirectoryRemovalsReady(target.core, directoryRemovals);
        await attemptImmediateAccountDirectoryRemovals(c.env.ACCOUNT_DIRECTORY, directoryRemovals);
      }
    );

    // The tombstone is keyed by the user id: the audits and the log name it by the same hash.
    const tombstoneIdHash =
      tombstoneId === null ? null : await anonymizedRef(tenantId, tombstoneId);

    // Step 6: Admin audit record only, by user_id_hash: no user is named any more.
    await recordAdminOperationAudit(c, {
      action: 'user.anonymized',
      resourceType: 'user',
      resourceId: userIdHash,
      metadata: {
        reason_code: body.reason_code,
        tombstone_id: tombstoneIdHash,
        retention_until: new Date(retentionUntil).toISOString(),
      },
    });

    log.info('User anonymized', {
      action: 'user_anonymize',
      userIdHash,
      reasonCode: body.reason_code,
      tombstoneIdHash,
    });

    return c.json({
      success: true,
      user_id_hash: userIdHash,
      tombstone_id: tombstoneId,
      reason_code: body.reason_code,
      deleted_at: new Date(nowTs * 1000).toISOString(),
      retention_until: new Date(retentionUntil).toISOString(),
      message: 'User data has been permanently deleted',
    });
  } catch (error) {
    // A hold placed after the check above: the anonymization stopped before anything was erased.
    if (error instanceof AccountDeletionHeldError) {
      return c.json(
        {
          error: 'legal_hold_active',
          error_description: 'User is under legal hold and cannot be anonymized',
        },
        409
      );
    }
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin anonymize user error', error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/**
 * GET /api/admin/audit-log
 * List audit log entries with filtering and pagination
 */
const AUDIT_LOG_RESULTS = ['success', 'failure', 'partial'];
const AUDIT_LOG_SEVERITIES = ['debug', 'info', 'warn', 'error', 'critical'];
const AUDIT_LOG_CLIENT_ID_PATTERN = /^[A-Za-z0-9._~:/@+=-]{1,256}$/;

export async function adminAuditLogListHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);

    // Get query parameters
    const page = parseInt(c.req.query('page') || '1', 10);
    const limit = Math.min(parseInt(c.req.query('limit') || '20', 10), 100);
    const offset = (page - 1) * limit;
    // Filters
    const userId = c.req.query('user_id');
    // action, result and severity take several values (repeated or comma-separated): OR within
    // the field, AND across fields.
    const actions = queryValues(c, 'action');
    const resultFilters = queryValues(c, 'result');
    const severityFilters = queryValues(c, 'severity');
    const resourceType = c.req.query('resource_type');
    const resourceId = c.req.query('resource_id');
    const clientIdFilter = c.req.query('client_id');
    const startDate = c.req.query('start_date'); // ISO 8601 format
    const endDate = c.req.query('end_date'); // ISO 8601 format

    if (['action', 'result', 'severity'].some((name) => blankFilter(c, name))) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Invalid action, result or severity filter.',
        },
        400
      );
    }
    if (
      actions.length > MAX_FILTER_VALUES ||
      resultFilters.length > MAX_FILTER_VALUES ||
      severityFilters.length > MAX_FILTER_VALUES
    ) {
      return c.json(
        { error: 'invalid_request', error_description: 'too many values in a filter' },
        400
      );
    }
    if (resultFilters.some((value) => !AUDIT_LOG_RESULTS.includes(value))) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'result must be success, failure or partial',
        },
        400
      );
    }
    if (severityFilters.some((value) => !AUDIT_LOG_SEVERITIES.includes(value))) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'severity must be one of debug, info, warn, error, critical',
        },
        400
      );
    }
    if (clientIdFilter && !AUDIT_LOG_CLIENT_ID_PATTERN.test(clientIdFilter)) {
      return c.json(
        { error: 'invalid_request', error_description: 'client_id is not a valid client id' },
        400
      );
    }

    // The log is unified (event_log): a user is matched by their anonymized id, which is also the
    // archive's plaintext `subject_id`, so the lookup comes before the read is built.
    let anonymizedUserId: string | null = null;
    if (userId) {
      anonymizedUserId = await resolveAuditUserAnonymizedId(c, tenantId, userId);
      if (!anonymizedUserId) {
        // Still validates the page and cursor (building the read refuses a bad one) before the
        // empty answer, as a list with a known user does.
        await getAuditHotQuerySupport(c.env, tenantId, {
          page: logPageRequest(c, tenantId, limit),
        });
        return c.json(emptyAuditLogListResponse(page, limit));
      }
    }

    const hotQuery = await getAuditHotQuerySupport(c.env, tenantId, {
      onCoverage: logCoverageHeaders(c),
      onReadCost: logReadCostHeaders(c),
      page: logPageRequest(c, tenantId, limit),
      // Admin configuration changes that older releases wrote here belong to the admin audit log.
      excludeRow: isAdminOperationCoreEventRow,
      // Each of these is also a SQL condition below; the archive read only decodes fewer rows.
      equals: archiveEquals({
        subject_id: anonymizedUserId ? [anonymizedUserId] : undefined,
        action: actions.length ? actions : undefined,
        result: resultFilters.length ? resultFilters : undefined,
        severity: severityFilters.length ? severityFilters : undefined,
        client_id: clientIdFilter ? [clientIdFilter] : undefined,
      }),
    });

    if (!hotQuery.supported || !hotQuery.context) {
      return createAuditHotQueryUnsupportedResponse(c, hotQuery);
    }

    const context = hotQuery.context;
    const { tableName, actionColumn, detailsColumn } = getAuditHotQuerySqlSpec(context);

    // Build WHERE clause - tenant_id is always first for index usage
    const conditions: string[] = ['tenant_id = ?'];
    const params: (string | number)[] = [tenantId];

    if (userId) {
      if (context.mode === 'legacy') {
        conditions.push('user_id = ?');
        params.push(userId);
      } else {
        conditions.push('anonymized_user_id = ?');
        params.push(anonymizedUserId as string);
      }
    }

    const anyOf = (column: string, values: string[]) => {
      if (values.length === 0) return;
      const [clause, bound] = inClause(column, values);
      conditions.push(clause);
      params.push(...bound);
    };
    anyOf(actionColumn, actions);

    if (context.mode === 'unified') {
      anyOf('result', resultFilters);
      if (clientIdFilter) {
        conditions.push('client_id = ?');
        params.push(clientIdFilter);
      }
    }
    anyOf('severity', severityFilters);

    const resourceFilter = buildAuditResourceFilter(context, resourceType, resourceId);
    if (resourceFilter.clause) {
      conditions.push(resourceFilter.clause.replace(/^ AND /, ''));
      params.push(...resourceFilter.params);
    }

    if (startDate) {
      const startTimestamp = buildAuditTimestamp(startDate);
      const storedStart =
        startTimestamp == null
          ? null
          : context.createdAtUnit === 'milliseconds'
            ? startTimestamp * 1000
            : startTimestamp;
      if (storedStart != null) {
        conditions.push('created_at >= ?');
        params.push(storedStart);
      }
    }

    if (endDate) {
      const endTimestamp = buildAuditTimestamp(endDate);
      const storedEnd =
        endTimestamp == null
          ? null
          : context.createdAtUnit === 'milliseconds'
            ? endTimestamp * 1000
            : endTimestamp;
      if (storedEnd != null) {
        conditions.push('created_at <= ?');
        params.push(storedEnd);
      }
    }

    const whereClause = `WHERE ${conditions.join(' AND ')}`;

    // An archive listing is paged by cursor and shows no total, and counting it would read the
    // whole window, so the count waits until a response without a cursor needs it.
    const countTotal = async () => {
      const countQuery = `SELECT COUNT(*) as total FROM ${tableName} ${whereClause}`;
      const countResult = await context.adapter.queryOne<{ total: number }>(countQuery, params);
      return countResult?.total || 0;
    };
    const total = context.archiveRead ? 0 : await countTotal();

    // Get audit log entries
    let entries: Array<Record<string, unknown>> = [];

    if (hotQuery.context.mode === 'legacy') {
      const query = `
        SELECT
          id,
          user_id,
          action,
          resource_type,
          resource_id,
          ip_address,
          user_agent,
          metadata_json,
          created_at,
          severity
        FROM audit_log
        ${whereClause}
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
      `;

      const result = await context.adapter.query<{
        id: string;
        user_id: string | null;
        action: string;
        resource_type: string | null;
        resource_id: string | null;
        ip_address: string | null;
        user_agent: string | null;
        metadata_json: string | null;
        created_at: number;
        severity: string | null;
      }>(query, [...params, limit, offset]);

      entries = result.map((row) => ({
        id: row.id,
        userId: row.user_id,
        action: row.action,
        resourceType: row.resource_type,
        resourceId: row.resource_id,
        ipAddress: row.ip_address,
        userAgent: row.user_agent,
        metadata: row.metadata_json ? JSON.parse(row.metadata_json) : null,
        severity: row.severity ?? 'info',
        createdAt: fromStoredAuditTimestamp(row.created_at, context),
      }));
    } else {
      const query = `
        SELECT
          id,
          anonymized_user_id,
          event_type,
          event_category,
          result,
          severity,
          error_code,
          error_message,
          client_id,
          session_id,
          request_id,
          details_json,
          created_at
        FROM event_log
        ${whereClause}
        ORDER BY created_at DESC, id DESC
        LIMIT ? OFFSET ?
      `;

      const result = await context.adapter.query<{
        id: string;
        anonymized_user_id: string | null;
        event_type: string;
        event_category: string;
        result: string;
        severity: string;
        error_code: string | null;
        error_message: string | null;
        client_id: string | null;
        session_id: string | null;
        request_id: string | null;
        details_json: string | null;
        created_at: number;
      }>(query, [...params, limit, offset]);

      const anonymizedIds = [
        ...new Set(result.map((row) => row.anonymized_user_id).filter(Boolean)),
      ] as string[];
      const userIdMap = await resolveAuditUserIdMap(c, tenantId, anonymizedIds);

      entries = result.map((row) => {
        const metadata = row.details_json ? JSON.parse(row.details_json) : null;
        const metadataObject =
          metadata && typeof metadata === 'object' && !Array.isArray(metadata)
            ? (metadata as Record<string, unknown>)
            : null;

        return {
          id: row.id,
          userId: row.anonymized_user_id ? (userIdMap.get(row.anonymized_user_id) ?? null) : null,
          action: row.event_type,
          resourceType:
            typeof metadataObject?.resourceType === 'string'
              ? metadataObject.resourceType
              : typeof metadataObject?.resource_type === 'string'
                ? metadataObject.resource_type
                : row.event_category,
          resourceId:
            typeof metadataObject?.resourceId === 'string'
              ? metadataObject.resourceId
              : typeof metadataObject?.resource_id === 'string'
                ? metadataObject.resource_id
                : row.client_id,
          ipAddress:
            typeof metadataObject?.ipAddress === 'string'
              ? metadataObject.ipAddress
              : typeof metadataObject?.ip_address === 'string'
                ? metadataObject.ip_address
                : null,
          userAgent:
            typeof metadataObject?.userAgent === 'string'
              ? metadataObject.userAgent
              : typeof metadataObject?.user_agent === 'string'
                ? metadataObject.user_agent
                : null,
          clientId: row.client_id,
          sessionId: row.session_id,
          requestId: row.request_id,
          result: row.result,
          severity: row.severity,
          errorCode: row.error_code,
          errorMessage: row.error_message,
          metadata,
          createdAt: fromStoredAuditTimestamp(row.created_at, context),
        };
      });
    }

    const archivePage = context.archiveRead?.pagination();
    if (archivePage)
      return c.json({
        entries,
        pagination: archivePage,
        coverage: context.archiveRead?.coverage(),
      });
    const shownTotal = context.archiveRead ? await countTotal() : total;
    return c.json({
      entries,
      pagination: {
        page,
        limit,
        total: shownTotal,
        totalPages: Math.ceil(shownTotal / limit),
      },
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin audit log list error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to fetch audit log',
      },
      500
    );
  }
}

/**
 * GET /api/admin/audit-log/:id
 * Get a specific audit log entry by ID
 */
export async function adminAuditLogGetHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const id = c.req.param('id')!;
    const hotQuery = await getAuditHotQuerySupport(c.env, tenantId, {
      ...logDetailWindow(c),
      onCoverage: logCoverageHeaders(c),
    });

    if (!id) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Audit log entry ID is required',
        },
        400
      );
    }

    if (!hotQuery.supported || !hotQuery.context) {
      return createAuditHotQueryUnsupportedResponse(c, hotQuery);
    }

    const context = hotQuery.context;
    const { tableName } = getAuditHotQuerySqlSpec(context);

    // Get audit log entry
    const coreAdapter = getCoreAdapter(c, tenantId);
    let resolvedUserId: string | null = null;
    let user = null;
    let responseBody: Record<string, unknown> | null = null;

    if (context.mode === 'legacy') {
      const entry = await context.adapter.queryOne<{
        id: string;
        user_id: string | null;
        action: string;
        resource_type: string | null;
        resource_id: string | null;
        ip_address: string | null;
        user_agent: string | null;
        metadata_json: string | null;
        created_at: number;
        severity: string | null;
      }>(
        `
        SELECT
          id,
          user_id,
          action,
          resource_type,
          resource_id,
          ip_address,
          user_agent,
          metadata_json,
          created_at,
          severity
        FROM ${tableName}
        WHERE id = ? AND tenant_id = ?
        `,
        [id, tenantId]
      );

      if (!entry) {
        return c.json(
          {
            error: 'not_found',
            error_description: 'Audit log entry not found',
          },
          404
        );
      }

      resolvedUserId = entry.user_id;
      responseBody = {
        id: entry.id,
        userId: entry.user_id,
        action: entry.action,
        resourceType: entry.resource_type,
        resourceId: entry.resource_id,
        ipAddress: entry.ip_address,
        userAgent: entry.user_agent,
        metadata: entry.metadata_json ? JSON.parse(entry.metadata_json) : null,
        severity: entry.severity ?? 'info',
        createdAt: fromStoredAuditTimestamp(entry.created_at, context),
      };
    } else {
      const entry = await context.adapter.queryOne<{
        id: string;
        anonymized_user_id: string | null;
        event_type: string;
        event_category: string;
        result: string;
        severity: string;
        error_code: string | null;
        error_message: string | null;
        client_id: string | null;
        session_id: string | null;
        request_id: string | null;
        details_json: string | null;
        created_at: number;
      }>(
        `
        SELECT
          id,
          anonymized_user_id,
          event_type,
          event_category,
          result,
          severity,
          error_code,
          error_message,
          client_id,
          session_id,
          request_id,
          details_json,
          created_at
        FROM ${tableName}
        WHERE id = ? AND tenant_id = ?
        `,
        [id, tenantId]
      );

      if (!entry) {
        return c.json(
          {
            error: 'not_found',
            error_description: 'Audit log entry not found',
          },
          404
        );
      }

      if (entry.anonymized_user_id) {
        const userIdMap = await resolveAuditUserIdMap(c, tenantId, [entry.anonymized_user_id]);
        resolvedUserId = userIdMap.get(entry.anonymized_user_id) ?? null;
      }

      const metadata = entry.details_json ? JSON.parse(entry.details_json) : null;
      const metadataObject =
        metadata && typeof metadata === 'object' && !Array.isArray(metadata)
          ? (metadata as Record<string, unknown>)
          : null;

      responseBody = {
        id: entry.id,
        userId: resolvedUserId,
        action: entry.event_type,
        resourceType:
          typeof metadataObject?.resourceType === 'string'
            ? metadataObject.resourceType
            : typeof metadataObject?.resource_type === 'string'
              ? metadataObject.resource_type
              : entry.event_category,
        resourceId:
          typeof metadataObject?.resourceId === 'string'
            ? metadataObject.resourceId
            : typeof metadataObject?.resource_id === 'string'
              ? metadataObject.resource_id
              : entry.client_id,
        ipAddress:
          typeof metadataObject?.ipAddress === 'string'
            ? metadataObject.ipAddress
            : typeof metadataObject?.ip_address === 'string'
              ? metadataObject.ip_address
              : null,
        userAgent:
          typeof metadataObject?.userAgent === 'string'
            ? metadataObject.userAgent
            : typeof metadataObject?.user_agent === 'string'
              ? metadataObject.user_agent
              : null,
        clientId: entry.client_id,
        sessionId: entry.session_id,
        requestId: entry.request_id,
        result: entry.result,
        severity: entry.severity,
        errorCode: entry.error_code,
        errorMessage: entry.error_message,
        metadata,
        createdAt: fromStoredAuditTimestamp(entry.created_at, context),
      };
    }

    if (resolvedUserId) {
      // The entry still answers when its user can no longer be read (suspended, locked).
      const runtimeUser = await findCanonicalRuntimeUser(c, tenantId, resolvedUserId).catch(
        (error: unknown) => {
          if (isInactiveAccountRouteError(error)) return null;
          throw error;
        }
      );
      if (runtimeUser) {
        user = {
          id: runtimeUser.id,
          email: runtimeUser.email,
          name: runtimeUser.name,
          picture: runtimeUser.picture,
        };
      }
    }

    return c.json({
      ...responseBody,
      user,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin audit log get error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to fetch audit log entry',
      },
      500
    );
  }
}

/**
 * Get signing key with private key for local token generation
 * GET /api/admin/signing-key
 *
 * Returns the active signing key including the private key (PEM format).
 * This is intended for load testing scripts that need to generate tokens locally.
 *
 * WARNING: This endpoint exposes the private key. Only use in controlled environments.
 */
export async function adminSigningKeyGetHandler(c: Context<{ Bindings: Env }>) {
  try {
    // Get the active key from KeyManager DO via RPC
    const tenantId = getTenantIdFromContext(c);
    const keyManagerId = c.env.KEY_MANAGER.idFromName(`${tenantId}-v3`);
    const keyManager = c.env.KEY_MANAGER.get(keyManagerId);

    const keyData = await keyManager.getActiveKeyWithPrivateRpc();

    if (!keyData || !keyData.privatePEM) {
      const log = getLogger(c).module('ADMIN');
      log.error('Failed to get signing key: no key data', { action: 'get_signing_key' });
      return c.json(
        {
          error: 'server_error',
          error_description: 'Failed to get signing key',
        },
        500
      );
    }

    return c.json({
      kid: keyData.kid,
      privatePEM: keyData.privatePEM,
      publicJWK: keyData.publicJWK,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin signing key get error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to get signing key',
        ...getErrorDetailsForResponse(error, c.env),
      },
      500
    );
  }
}

/**
 * Register a refresh token family for load testing (V2)
 * POST /api/admin/tokens/register
 *
 * Registers a pre-generated refresh token with the RefreshTokenRotator DO.
 * This allows load testing scripts to generate tokens locally and register
 * them with the token rotation system.
 *
 * V2: Uses version-based theft detection. The token's jti is stored,
 * and the initial version is returned for inclusion in the rtv claim.
 *
 * Request body:
 * {
 *   "token": "eyJ...", // JWT refresh token (must contain jti claim)
 *   "userId": "user-123",
 *   "clientId": "client-456",
 *   "scope": "openid profile email",
 *   "ttl": 2592000 // optional, seconds (default: 30 days)
 * }
 *
 * Response:
 * {
 *   "success": true,
 *   "version": 1,        // Initial version for rtv claim
 *   "jti": "...",        // JTI stored in DO
 *   "expiresIn": 2592000
 * }
 */
export async function adminTokenRegisterHandler(c: Context<{ Bindings: Env }>) {
  try {
    const body = await c.req.json<{
      token: string;
      userId: string;
      clientId: string;
      scope: string;
      ttl?: number;
    }>();

    const { token, userId, clientId, scope, ttl = 30 * 24 * 60 * 60 } = body;

    if (!token || !userId || !clientId || !scope) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'token, userId, clientId, and scope are required',
        },
        400
      );
    }

    // Extract jti from JWT token
    // JWT format: header.payload.signature
    // We need to decode the payload to get the jti
    let jti: string;
    try {
      const parts = token.split('.');
      if (parts.length !== 3) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'Invalid JWT format',
          },
          400
        );
      }

      // Decode base64url payload
      const payloadBase64 = parts[1];
      const payloadJson = atob(payloadBase64.replace(/-/g, '+').replace(/_/g, '/'));
      const payload = JSON.parse(payloadJson) as { jti?: string };

      if (!payload.jti) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'JWT must contain a jti claim',
          },
          400
        );
      }

      jti = payload.jti;
    } catch (parseError) {
      logSanitizedError('Failed to parse JWT', parseError);
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Failed to parse JWT token',
        },
        400
      );
    }

    const { stub: rotator, resolution } = getRefreshTokenRotatorStubByJti(
      c.env,
      clientId,
      jti,
      getTenantIdFromContext(c)
    );

    // Create token family using V3 API (with generation and shard info)
    // V3 stores generation/shardIndex for proper JTI generation during rotation
    const response = await rotator.fetch(
      new Request('https://refresh-token-rotator/family', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          jti, // Full JTI with v{gen}_{shard}_ prefix
          userId,
          clientId,
          scope,
          ttl,
          // V3: Include generation and shard for DO to store
          ...(resolution.generation > 0 &&
            resolution.shardIndex !== null && {
              generation: resolution.generation,
              shardIndex: resolution.shardIndex,
            }),
        }),
      })
    );

    if (!response.ok) {
      const error = await readResponseTextWithLimit(
        response,
        TOKEN_REGISTRATION_ERROR_BODY_MAX_BYTES
      );
      logSanitizedError('Failed to register token', error);
      return c.json(
        {
          error: 'server_error',
          error_description: 'Failed to register token',
        },
        500
      );
    }

    // V2 response format
    const result = (await response.json()) as {
      version: number;
      newJti: string;
      expiresIn: number;
      allowedScope: string;
    };

    return c.json(
      {
        success: true,
        version: result.version, // V2: Return version for rtv claim
        jti: result.newJti,
        expiresIn: result.expiresIn,
      },
      201
    );
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin token register error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to register token',
        ...getErrorDetailsForResponse(error, c.env),
      },
      500
    );
  }
}

/**
 * Create test session for load testing
 * POST /api/admin/test-sessions
 *
 * Creates a session for a specified user without requiring login.
 * This is intended for load testing and conformance testing only.
 */
export async function adminTestSessionCreateHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const authCtx = createAuthContextFromHono(c, tenantId);

    const body = await c.req.json<{
      user_id: string;
      ttl_seconds?: number;
    }>();

    const { user_id } = body;
    // A test session lasts no longer than any session can (the highest session.max_ttl): what is
    // kept for a session's lifetime, such as the relying parties it signed in to, relies on it.
    const ttl_seconds = Math.min(
      body.ttl_seconds ?? 3600,
      Math.floor(SESSION_MAX_TTL_DEFINITION.maxMs / 1000)
    );

    if (!user_id) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'user_id is required',
        },
        400
      );
    }

    const runtimeUser = await findCanonicalRuntimeUser(c, tenantId, user_id);
    if (!runtimeUser) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'The requested resource was not found',
        },
        404
      );
    }

    const userEmail = runtimeUser.email;
    const userName = runtimeUser.name;

    // Create session in SessionStore DO (sharded) via RPC
    const now = Date.now();
    const expiresAt = now + ttl_seconds * 1000;

    const { stub: sessionStore, sessionId } = await getSessionStoreForNewSession(
      c.env,
      getTenantIdFromContext(c)
    );

    try {
      await sessionStore.createSessionRpc(
        sessionId,
        user_id,
        ttl_seconds,
        {
          amr: ['admin_api'],
          email: userEmail,
          name: userName,
        },
        getTenantIdFromContext(c),
        { kind: 'unchanged', path: 'admin:test-session' }
      );
    } catch (error) {
      const incomplete = logQueryErrorResponse(c, error);
      if (incomplete) return incomplete;
      logSanitizedError('Failed to create session', error);
      return c.json(
        {
          error: 'server_error',
          error_description: 'Failed to create session',
        },
        500
      );
    }

    // D1 insert is handled by SessionStore.saveToD1() asynchronously
    // (removed duplicate blocking D1 INSERT for performance optimization)

    const log = getLogger(c).module('ADMIN');
    log.info('Created test session for user', {
      action: 'create_test_session',
      userId: user_id,
      sessionId,
    });

    return c.json(
      {
        session_id: sessionId,
        user_id: user_id,
        expires_at: expiresAt,
        cookie_value: `authrim_session=${sessionId}; Path=/; HttpOnly; SameSite=None; Secure; Max-Age=${ttl_seconds}`,
      },
      201
    );
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin test session create error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create test session',
        ...getErrorDetailsForResponse(error, c.env),
      },
      500
    );
  }
}

// =============================================================================
// Test Email Code Handler - For Load Testing
// =============================================================================

const EMAIL_CODE_TTL = 5 * 60; // 5 minutes in seconds

/**
 * Generate a cryptographically secure 6-digit OTP code
 */
function generateEmailCode(): string {
  const array = new Uint32Array(1);
  crypto.getRandomValues(array);
  return (array[0] % 1000000).toString().padStart(6, '0');
}

/**
 * Hash an email code using HMAC-SHA256
 */
async function hashEmailCode(
  code: string,
  email: string,
  sessionId: string,
  issuedAt: number,
  secret: string
): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(`${code}:${email.toLowerCase()}:${sessionId}:${issuedAt}`);
  const keyData = encoder.encode(secret);

  const key = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign']
  );

  const signature = await crypto.subtle.sign('HMAC', key, data);
  const hashArray = Array.from(new Uint8Array(signature));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Hash an email address using SHA-256
 */
async function hashEmail(email: string): Promise<string> {
  const encoder = new TextEncoder();
  const data = encoder.encode(email.toLowerCase());
  const hashBuffer = await crypto.subtle.digest('SHA-256', data);
  const hashArray = Array.from(new Uint8Array(hashBuffer));
  return hashArray.map((b) => b.toString(16).padStart(2, '0')).join('');
}

/**
 * Generate test email code for load testing
 * POST /api/admin/test/email-codes
 *
 * Creates an OTP challenge without sending an email.
 * Returns the plaintext code for use in load testing.
 *
 * Request body:
 * {
 *   "email": "user@example.com"
 * }
 *
 * Response:
 * {
 *   "success": true,
 *   "code": "123456",
 *   "otpSessionId": "uuid-v4",
 *   "expiresAt": 1702345678
 * }
 */
export async function adminTestEmailCodeHandler(c: Context<{ Bindings: Env }>) {
  try {
    const body = await c.req.json<{
      email: string;
      create_user?: boolean;
    }>();

    const { email } = body;

    if (!email) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'email is required',
        },
        400
      );
    }

    // Email validation
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Invalid email format',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);
    const createUser = body.create_user !== false;
    const tenantMetadata = getTenantMetadataContextFromHono(c);
    const tenantD1 = usesRoutedAccountStorage(tenantMetadata);
    const effectiveStorageProfile = {
      id: tenantD1 ? 'builtin:storage:tenant-d1' : 'builtin:storage:standard',
      sessionColdPersistence: tenantD1 ? 'disabled' : 'enabled',
    } as const;
    let resolvedOtpUser: CanonicalOtpLoginUser | null = null;

    if (tenantD1) {
      try {
        const accountData = await timeManagementRequestDiagnosticOperation(
          c,
          'mg_otp_route_lookup',
          () =>
            resolveOtpAccountCoreDataContextByIdentifierFromHono(c, {
              indexKind: 'email_exact',
              identifier: email.toLowerCase(),
              trustedEmail: email,
            })
        );
        resolvedOtpUser = accountData.user;
      } catch (error) {
        const incomplete = logQueryErrorResponse(c, error);
        if (incomplete) return incomplete;
        if (error instanceof Error && error.message === 'account_data_route_not_found') {
          if (!createUser) {
            return c.json(
              {
                error: 'invalid_request',
                error_description: 'User does not exist and create_user is false',
              },
              404
            );
          }
          return c.json(
            {
              error: 'conflict',
              error_description:
                'Tenant D1 test users must be provisioned before generating an email code',
            },
            409
          );
        }
        throw error;
      }
    }

    const runtimeUsers = tenantD1
      ? null
      : new CanonicalRuntimeUserStore({
          coreAdapter: createAccountAuthContextFromHono(c, tenantId).coreAdapter,
          piiAdapter: createPIIContextFromHono(c, tenantId).defaultPiiAdapter,
          tenantId,
        });
    let userId: string | null = null;
    let userEmail: string | null = null;
    let userName: string | null = null;

    const lookupUser = await timeManagementRequestDiagnosticOperation(
      c,
      'mg_otp_user_lookup',
      (): Promise<{ id: string; email: string | null; name: string | null } | null> =>
        tenantD1
          ? Promise.resolve(resolvedOtpUser)
          : runtimeUsers
            ? runtimeUsers.findByEmail(email.toLowerCase(), { includeInactive: true })
            : Promise.reject(new Error('test_email_code_runtime_user_store_unavailable'))
    );
    const existingUser = lookupUser;
    if (existingUser) {
      userId = existingUser.id;
      userEmail = existingUser.email;
      userName = existingUser.name;
    }

    // create_user option: if false, don't create new user (for benchmarks with pre-seeded users)
    if (!userId) {
      if (!createUser) {
        return c.json(
          {
            error: 'invalid_request',
            error_description: 'User does not exist and create_user is false',
          },
          404
        );
      }

      const preferredUsername = email.split('@')[0];

      userId = generateId();
      if (!runtimeUsers) {
        throw new Error('test_email_code_runtime_user_store_unavailable');
      }
      await runtimeUsers.syncUser({
        userId,
        email: email.toLowerCase(),
        active: true,
        emailVerified: false,
        phoneNumberVerified: false,
        userType: 'end_user',
        sourceRef: 'admin:test-email-code',
        piiFields: {
          preferred_username: true,
        },
        sensitiveValues: {
          preferred_username: preferredUsername,
        },
      });

      userEmail = email.toLowerCase();
      userName = preferredUsername;
    }

    // Generate OTP session ID for session binding
    const otpSessionId = crypto.randomUUID();
    const issuedAt = Date.now();
    const expiresAt = issuedAt + EMAIL_CODE_TTL * 1000;

    // Generate 6-digit OTP code
    const code = generateEmailCode();

    // Get HMAC secret from environment
    const hmacSecret = c.env.OTP_HMAC_SECRET || c.env.ISSUER_URL;

    // Parallelize independent operations: hash computations + DO stub retrieval
    const [codeHash, emailHash, challengeStore] = await timeManagementRequestDiagnosticOperation(
      c,
      'mg_otp_challenge_prepare',
      () =>
        Promise.all([
          hashEmailCode(code, email.toLowerCase(), otpSessionId, issuedAt, hmacSecret),
          hashEmail(email.toLowerCase()),
          getChallengeStoreByChallengeId(c.env, otpSessionId, getTenantIdFromContext(c)),
        ])
    );

    await timeManagementRequestDiagnosticOperation(c, 'mg_otp_challenge_store', () =>
      challengeStore.storeChallengeRpc({
        id: `email_code:${otpSessionId}`,
        tenantId: getTenantIdFromContext(c),
        type: 'email_code',
        userId: userId,
        challenge: codeHash,
        ttl: EMAIL_CODE_TTL,
        email: email.toLowerCase(),
        metadata: {
          email_hash: emailHash,
          otp_session_id: otpSessionId,
          issued_at: issuedAt,
          purpose: 'login',
        },
      })
    );

    const log = getLogger(c).module('ADMIN');
    log.info('Created test email code for user', {
      action: 'create_test_email_code',
      userId,
      otpSessionId,
    });

    return c.json(
      {
        success: true,
        code,
        otpSessionId,
        expiresAt: Math.floor(expiresAt / 1000),
        userId: userId,
        runtime_profile: {
          storage_profile_id: effectiveStorageProfile.id,
          session_cold_persistence: effectiveStorageProfile.sessionColdPersistence,
        },
      },
      201
    );
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    const unavailableResponse = createDataTemporarilyUnavailableResponse(c, error);
    if (unavailableResponse) return unavailableResponse;
    logSanitizedError('Admin test email code error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create test email code',
        ...getErrorDetailsForResponse(error, c.env),
      },
      500
    );
  }
}

// =============================================================================
// Admin Consent Management
// =============================================================================

/**
 * GET /api/admin/users/:userId/consents
 * List consents for a specific user
 */
export async function adminUserConsentsListHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = c.req.param('userId')!;
    if (!userId) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'User ID is required',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);

    // findCanonicalRuntimeUser resolves the user's account databases for this request.
    const runtimeUser = await findCanonicalRuntimeUser(c, tenantId, userId, {
      includeInactive: true,
    });
    if (!runtimeUser) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'User not found',
        },
        404
      );
    }

    // Consents are stored with the user in its account database; client records are tenant
    // metadata.
    const consentsResult = await listOAuthClientConsentsWithClients({
      accountCore: createAccountAuthContextFromHono(c, tenantId).coreAdapter,
      tenantMetadata: getCoreAdapter(c, tenantId),
      tenantId,
      userId,
    });

    const consents = consentsResult.map((row) => ({
      id: row.id,
      clientId: row.client_id,
      clientName: row.client_name ?? undefined,
      clientLogoUri: row.logo_uri ?? undefined,
      scopes: row.scope.split(' '),
      selectedScopes: row.selected_scopes ? JSON.parse(row.selected_scopes) : undefined,
      grantedAt: row.granted_at,
      expiresAt: row.expires_at ?? undefined,
      policyVersions:
        row.privacy_policy_version || row.tos_version
          ? {
              privacyPolicyVersion: row.privacy_policy_version ?? undefined,
              tosVersion: row.tos_version ?? undefined,
              consentVersion: row.consent_version ?? 1,
            }
          : undefined,
    }));

    return c.json({
      userId,
      consents,
      total: consents.length,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin user consents list error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to list user consents',
      },
      500
    );
  }
}

/**
 * DELETE /api/admin/users/:userId/consents/:clientId
 * Revoke consent for a specific user and client (admin action)
 */
export async function adminUserConsentRevokeHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = c.req.param('userId')!;
    const clientId = c.req.param('clientId')!;

    if (!userId || !clientId) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'User ID and Client ID are required',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);
    // Consents and their history are stored with the user in its account database.
    if (!(await resolveAdminTargetAccount(c, userId))) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Consent not found',
        },
        404
      );
    }
    const authCtx = createAccountAuthContextFromHono(c, tenantId);

    // Check if consent exists
    const existingConsent = await authCtx.coreAdapter.query<{
      id: string;
      scope: string;
    }>(
      `SELECT id, scope FROM protocol_release_consents
       WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND target_id = ?`,
      [tenantId, userId, clientId]
    );

    if (existingConsent.length === 0) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Consent not found',
        },
        404
      );
    }

    const consent = existingConsent[0];
    const previousScopes = consent.scope.split(' ');

    // Ends the tokens issued under the consent, then deletes it; a failure leaves the consent in
    // place so that a retry can complete the withdrawal.
    const { revokedAt: now, refreshTokenFamilies: familyCount } = await withdrawOAuthClientConsent(
      c.env,
      authCtx.coreAdapter,
      { tenantId, userId, clientId, previousScopes }
    );

    // Invalidate consent cache
    await invalidateConsentCache(c.env, userId, tenantId, clientId);

    const log = getLogger(c).module('ADMIN');
    // Publish consent.revoked event
    publishEvent(c, {
      type: CONSENT_EVENTS.REVOKED,
      tenantId,
      data: {
        userId,
        clientId,
        scopes: previousScopes,
        previousScopes,
        revocationReason: 'admin_action',
        initiatedBy: 'admin',
      } satisfies ExtendedConsentEventData,
    }).catch((err) => {
      log.error(
        'Failed to publish consent.revoked event',
        { action: 'publish_event' },
        err as Error
      );
    });

    log.info('Revoked consent', {
      action: 'consent_revoke',
      userId,
      clientId,
      refreshTokenFamilies: familyCount,
    });

    await recordAdminOperationAudit(c, {
      action: 'user.consent_revoked',
      resourceType: 'user',
      resourceId: userId,
      metadata: {
        client_id: clientId,
        scopes: previousScopes,
      },
      endUser: { userId: userId, action: 'consent.revoked' },
    });

    return c.json({
      success: true,
      userId,
      clientId,
      revokedAt: now,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    logSanitizedError('Admin user consent revoke error', error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to revoke consent',
      },
      500
    );
  }
}

// =============================================================================
// Phase 2: Client Usage Statistics
// =============================================================================

/**
 * GET /api/admin/clients/:id/usage
 * Get usage statistics for a specific client (API calls, rate limits, bandwidth)
 */
export async function adminClientUsageHandler(c: Context<{ Bindings: Env }>) {
  const tenantId = getTenantIdFromContext(c);
  const clientId = c.req.param('id')!;

  if (!clientId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  // Parse date range (optional, defaults to last 30 days)
  const fromParam = c.req.query('from');
  const toParam = c.req.query('to');

  const now = new Date();
  const defaultFrom = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000); // 30 days ago

  const from = fromParam ? new Date(fromParam) : defaultFrom;
  const to = toParam ? new Date(toParam) : now;

  if (isNaN(from.getTime()) || isNaN(to.getTime())) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
      variables: { field: 'date', reason: 'Invalid date format. Use ISO 8601.' },
    });
  }

  const fromTs = Math.floor(from.getTime() / 1000);
  const toTs = Math.floor(to.getTime() / 1000);

  try {
    const hotQuery = await getAuditHotQuerySupport(c.env, tenantId, {
      onCoverage: logCoverageHeaders(c),
    });
    if (!hotQuery.supported || !hotQuery.context) {
      return createAuditHotQueryUnsupportedResponse(c, hotQuery);
    }
    const { tableName, actionColumn, detailsColumn } = getAuditHotQuerySqlSpec(hotQuery.context);
    const auditAdapter = hotQuery.context.adapter;
    const coreAdapter = getCoreAdapter(c, tenantId);
    const clientClause =
      hotQuery.context.mode === 'legacy'
        ? `((resource_type = 'client' AND resource_id = ?) OR ${getAuditJsonTextExpr(detailsColumn, 'client_id', hotQuery.context.dialect)} = ? OR ${getAuditJsonTextExpr(detailsColumn, 'clientId', hotQuery.context.dialect)} = ?)`
        : `(client_id = ? OR ${getAuditJsonTextExpr(detailsColumn, 'client_id', hotQuery.context.dialect)} = ? OR ${getAuditJsonTextExpr(detailsColumn, 'clientId', hotQuery.context.dialect)} = ? OR (${getAuditJsonTextExpr(detailsColumn, 'resourceType', hotQuery.context.dialect)} = 'client' AND ${getAuditJsonTextExpr(detailsColumn, 'resourceId', hotQuery.context.dialect)} = ?))`;
    const clientBindings =
      hotQuery.context.mode === 'legacy'
        ? [clientId, clientId, clientId]
        : [clientId, clientId, clientId, clientId];

    // Verify client exists and belongs to tenant using KV cache (with D1 fallback)
    const client = await getClient(c.env, tenantId, clientId, coreAdapter, {
      includeDisabled: true,
    });

    if (!client || client.tenant_id !== tenantId) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'client', id: clientId },
      });
    }

    // Calculate time boundaries for 24h, 7d, 30d
    const nowTs = Math.floor(now.getTime() / 1000);
    const ts24h = nowTs - 24 * 60 * 60;
    const ts7d = nowTs - 7 * 24 * 60 * 60;
    const ts30d = nowTs - 30 * 24 * 60 * 60;

    // Query token issuance statistics from audit_log
    // Frontend expects: tokens_issued_24h, tokens_issued_7d, tokens_issued_30d, active_sessions, last_token_issued_at
    const [tokenStats, activeSessionsResult, lastTokenResult] = await Promise.all([
      // Token issuance counts for 24h, 7d, 30d
      auditAdapter.queryOne<{
        tokens_24h: number;
        tokens_7d: number;
        tokens_30d: number;
      }>(
        `SELECT
          SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as tokens_24h,
          SUM(CASE WHEN created_at >= ? THEN 1 ELSE 0 END) as tokens_7d,
          COUNT(*) as tokens_30d
        FROM ${tableName}
        WHERE tenant_id = ?
          AND ${actionColumn} LIKE 'token.%'
          AND ${clientClause}
          AND created_at >= ?`,
        [
          ...getAuditTimeRange(ts24h, ts24h, hotQuery.context).slice(0, 1),
          ...getAuditTimeRange(ts7d, ts7d, hotQuery.context).slice(0, 1),
          tenantId,
          ...clientBindings,
          ...getAuditTimeRange(ts30d, ts30d, hotQuery.context).slice(0, 1),
        ]
      ),

      // Active sessions count (sessions that haven't expired)
      coreAdapter.queryOne<{ active_sessions: number }>(
        `SELECT COUNT(DISTINCT sc.session_id) as active_sessions
          FROM session_clients sc
           JOIN sessions s ON s.id = sc.session_id
          WHERE sc.client_id = ? AND sc.tenant_id = ? AND s.tenant_id = ? AND s.expires_at > ?`,
        [clientId, tenantId, tenantId, nowTs]
      ),

      // Last token issued timestamp
      auditAdapter.queryOne<{ last_token_at: number | null }>(
        `SELECT MAX(created_at) as last_token_at
        FROM ${tableName}
        WHERE tenant_id = ?
          AND ${actionColumn} LIKE 'token.%'
          AND ${clientClause}`,
        [tenantId, ...clientBindings]
      ),
    ]);

    // Return in the format expected by frontend (ClientUsage interface)
    return c.json({
      tokens_issued_24h: tokenStats?.tokens_24h ?? 0,
      tokens_issued_7d: tokenStats?.tokens_7d ?? 0,
      tokens_issued_30d: tokenStats?.tokens_30d ?? 0,
      active_sessions: activeSessionsResult?.active_sessions ?? 0,
      last_token_issued_at: lastTokenResult?.last_token_at
        ? hotQuery.context.createdAtUnit === 'milliseconds'
          ? lastTokenResult.last_token_at
          : lastTokenResult.last_token_at * 1000
        : null,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    const log = getLogger(c).module('ADMIN');
    log.error('Failed to get client usage statistics', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// =============================================================================
// Phase 3: User Activity Log
// =============================================================================

/**
 * GET /api/admin/users/:id/activity-log
 * Get user activity history from audit logs
 */
export async function adminUserActivityLogHandler(c: Context<{ Bindings: Env }>) {
  const tenantId = getTenantIdFromContext(c);
  const userId = c.req.param('id')!;

  if (!userId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  // Parse pagination
  const limit = Math.min(parseInt(c.req.query('limit') ?? '20', 10), 100);
  const cursor = c.req.query('cursor');

  // Parse filters
  const actionFilter = c.req.query('action'); // e.g., 'auth.login', 'token.*'
  const fromParam = c.req.query('from');
  const toParam = c.req.query('to');

  try {
    let activityCursor: { created_at: number; id: string } | undefined;
    if (cursor) {
      try {
        const value: unknown = JSON.parse(atob(cursor));
        if (
          !value ||
          typeof value !== 'object' ||
          !('created_at' in value) ||
          typeof value.created_at !== 'number' ||
          !Number.isSafeInteger(value.created_at) ||
          value.created_at < 0 ||
          !('id' in value) ||
          typeof value.id !== 'string' ||
          !value.id ||
          value.id.length > 256
        )
          throw new Error();
        activityCursor = { created_at: value.created_at, id: value.id };
      } catch {
        return c.json(
          { error: 'invalid_request', error_description: 'Invalid activity cursor.' },
          400
        );
      }
    }
    // The existing activity cursor stays in the SQL predicate; request one extra row for it.
    const hotQuery = await getAuditHotQuerySupport(c.env, tenantId, {
      onCoverage: logCoverageHeaders(c),
      page: { limit: limit + 1, scope: JSON.stringify([tenantId, c.req.path, userId]) },
      storedCursorTime: activityCursor?.created_at,
      // An admin who is also a user of this tenant would otherwise see their own console changes.
      excludeRow: isAdminOperationCoreEventRow,
    });
    if (!hotQuery.supported || !hotQuery.context) {
      return createAuditHotQueryUnsupportedResponse(c, hotQuery);
    }
    const context = hotQuery.context;
    const { tableName, actionColumn, detailsColumn } = getAuditHotQuerySqlSpec(context);
    const coreAdapter = getCoreAdapter(c, tenantId);
    const auditAdapter = context.adapter;

    if (!(await findCanonicalRuntimeUser(c, tenantId, userId, { includeInactive: true }))) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'user', id: userId },
      });
    }

    let subjectFilterClause = '';
    let subjectBindings: (string | number)[] = [];
    if (context.mode === 'legacy') {
      subjectFilterClause = 'AND user_id = ?';
      subjectBindings = [userId];
    } else {
      const anonymizedUserId = await resolveAuditUserAnonymizedId(c, tenantId, userId);
      if (!anonymizedUserId) {
        return c.json({
          data: [],
          pagination: {
            has_more: false,
            next_cursor: undefined,
          },
        });
      }
      subjectFilterClause = 'AND anonymized_user_id = ?';
      subjectBindings = [anonymizedUserId];
    }

    // Build query
    let query = `
      SELECT id, ${actionColumn} as action, ${detailsColumn} as details, created_at
      ${context.mode === 'legacy' ? ', ip_address, user_agent' : ', ip_address, user_agent, result, severity, error_code, error_message, client_id, session_id, request_id'}
      FROM ${tableName}
      WHERE tenant_id = ?
        ${subjectFilterClause}
    `;
    const bindings: (string | number)[] = [tenantId, ...subjectBindings];

    // Apply action filter
    if (actionFilter) {
      if (actionFilter.includes('*')) {
        query += ` AND ${actionColumn} LIKE ?`;
        bindings.push(actionFilter.replace(/\*/g, '%'));
      } else {
        query += ` AND ${actionColumn} = ?`;
        bindings.push(actionFilter);
      }
    }

    // Apply date filters
    if (fromParam) {
      const fromTs = buildAuditTimestamp(fromParam);
      if (fromTs != null) {
        query += ' AND created_at >= ?';
        bindings.push(context.createdAtUnit === 'milliseconds' ? fromTs * 1000 : fromTs);
      }
    }
    if (toParam) {
      const toTs = buildAuditTimestamp(toParam);
      if (toTs != null) {
        query += ' AND created_at <= ?';
        bindings.push(context.createdAtUnit === 'milliseconds' ? toTs * 1000 : toTs);
      }
    }

    // Apply cursor (created_at based)
    if (activityCursor) {
      query += ' AND (created_at < ? OR (created_at = ? AND id < ?))';
      bindings.push(activityCursor.created_at, activityCursor.created_at, activityCursor.id);
    }

    query += ' ORDER BY created_at DESC, id DESC LIMIT ?';
    bindings.push(limit + 1);

    const activities = await auditAdapter.query<{
      id: string;
      action: string;
      details: string | null;
      created_at: number;
      ip_address?: string | null;
      user_agent?: string | null;
      result?: string | null;
      severity?: string | null;
      error_code?: string | null;
      error_message?: string | null;
      client_id?: string | null;
      session_id?: string | null;
      request_id?: string | null;
    }>(query, bindings);

    const hasMore = activities.length > limit;
    const data = hasMore ? activities.slice(0, limit) : activities;

    // Format response
    const formattedData = data.map((row) => ({
      id: row.id,
      action: row.action,
      details: (() => {
        const parsed = row.details ? JSON.parse(row.details) : null;
        if (context.mode === 'legacy') {
          return parsed;
        }
        return {
          ...(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as Record<string, unknown>)
            : parsed
              ? { value: parsed }
              : {}),
          result: row.result ?? null,
          severity: row.severity ?? null,
          error_code: row.error_code ?? null,
          error_message: row.error_message ?? null,
          client_id: row.client_id ?? null,
          session_id: row.session_id ?? null,
          request_id: row.request_id ?? null,
        };
      })(),
      timestamp: fromStoredAuditTimestamp(row.created_at, context),
      ip_address: row.ip_address ?? null,
      user_agent: row.user_agent ?? null,
    }));

    // Generate next cursor
    let nextCursor: string | undefined;
    if (hasMore && data.length > 0) {
      const lastItem = data[data.length - 1];
      nextCursor = btoa(JSON.stringify({ created_at: lastItem.created_at, id: lastItem.id }));
    }

    return c.json({
      data: formattedData,
      pagination: {
        has_more: hasMore,
        next_cursor: nextCursor,
      },
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    const log = getLogger(c).module('ADMIN');
    log.error('Failed to get user activity log', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// =============================================================================
// Phase 3: Send Email to User
// =============================================================================

const ADMIN_USER_EMAIL_SUBJECTS: Record<string, string> = {
  password_reset: 'Reset your password',
  welcome: 'Welcome to Authrim',
  verification: 'Verify your email address',
  notification: 'Account notification',
  security_alert: 'Security alert',
  account_locked: 'Your account was locked',
  account_suspended: 'Your account was suspended',
};

function escapeAdminEmailHtml(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#039;');
}

function adminUserEmailContent(
  template: string,
  subject: string | undefined,
  variables: Record<string, string> | undefined
): { subject: string; html: string; text: string } {
  const fallbackSubject = ADMIN_USER_EMAIL_SUBJECTS[template] ?? 'Account notification';
  const normalizedSubject = (subject ?? fallbackSubject).replace(/[\r\n]+/gu, ' ').trim();
  const safeSubject = (normalizedSubject || fallbackSubject).slice(0, 998);
  const entries = Object.entries(variables ?? {}).sort(([left], [right]) =>
    left.localeCompare(right)
  );
  const textDetails = entries.map(([key, value]) => `${key}: ${value}`).join('\n');
  const htmlDetails = entries.length
    ? `<dl>${entries
        .map(
          ([key, value]) =>
            `<dt><strong>${escapeAdminEmailHtml(key)}</strong></dt><dd>${escapeAdminEmailHtml(value)}</dd>`
        )
        .join('')}</dl>`
    : '';
  const text = [safeSubject, textDetails].filter(Boolean).join('\n\n');
  return {
    subject: safeSubject,
    html: `<!doctype html><html><body><h1>${escapeAdminEmailHtml(safeSubject)}</h1>${htmlDetails}</body></html>`,
    text,
  };
}

/**
 * POST /api/admin/users/:id/send-email
 * Send an email to a user (password reset, notification, etc.)
 */
export async function adminUserSendEmailHandler(c: Context<{ Bindings: Env }>) {
  const tenantId = getTenantIdFromContext(c);
  const userId = c.req.param('id')!;

  if (!userId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  try {
    const body = await c.req.json<{
      template: string;
      subject?: string;
      variables?: Record<string, string>;
    }>();

    // Validate template
    const allowedTemplates = [
      'password_reset',
      'welcome',
      'verification',
      'notification',
      'security_alert',
      'account_locked',
      'account_suspended',
    ];

    if (!body.template || !allowedTemplates.includes(body.template)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: {
          field: 'template',
          reason: `Must be one of: ${allowedTemplates.join(', ')}`,
        },
      });
    }

    const runtimeUser = await findCanonicalRuntimeUser(c, tenantId, userId, {
      includeInactive: true,
    });
    if (!runtimeUser) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
        variables: { resource: 'user', id: userId },
      });
    }

    const userEmail = runtimeUser.email;

    if (!userEmail) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'user', reason: 'User does not have an email address' },
      });
    }

    const emailJobId = crypto.randomUUID();
    const nowTs = Math.floor(Date.now() / 1000);
    const content = adminUserEmailContent(body.template, body.subject, body.variables);
    const delivery = await produceNotificationDelivery(c.env, {
      owner: { owner: 'tenant', tenantId },
      intentId: `admin-user-email:${emailJobId}`,
      outboxId: `notification:${emailJobId}`,
      notificationKind: `admin.user-email.${body.template}`,
      accountId: userId,
      idempotencyKey: `admin-user-email:${emailJobId}`,
      expiresAt: nowTs + 24 * 60 * 60,
      payload: {
        channel: 'email',
        to: userEmail,
        from: c.env.EMAIL_FROM || 'noreply@authrim.dev',
        subject: content.subject,
        body: content.html,
        metadata: { textBody: content.text, template: body.template },
      },
    });

    if (delivery.delivery === 'permanent_failure') {
      await recordAdminOperationAudit(c, {
        action: 'email.delivery_failed',
        resourceType: 'user',
        resourceId: userId,
        metadata: {
          template: body.template,
          email_job_id: emailJobId,
          delivery_intent_id: delivery.reference.intentId,
        },
        endUser: { userId: userId },
      });
      return c.json(
        {
          error: 'email_delivery_failed',
          error_description: 'The email delivery provider rejected the message.',
          email_job_id: emailJobId,
        },
        502
      );
    }

    const deliveryStatus = delivery.delivery === 'delivered' ? 'provider_accepted' : 'queued';

    // Write audit log
    await recordAdminOperationAudit(c, {
      action: 'email.queued',
      resourceType: 'user',
      resourceId: userId,
      metadata: {
        template: body.template,
        email_job_id: emailJobId,
        delivery_intent_id: delivery.reference.intentId,
        delivery_status: deliveryStatus,
      },
      endUser: { userId: userId },
    });

    return c.json({
      success: true,
      email_job_id: emailJobId,
      user_id: userId,
      template: body.template,
      status: deliveryStatus,
      created_at: new Date(nowTs * 1000).toISOString(),
    });
  } catch (error) {
    if (error instanceof NotificationQuotaExceededError) {
      const refused = emailQuotaExceededResponse(error);
      return c.json(refused.body, 429, refused.headers);
    }
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    const log = getLogger(c).module('ADMIN');
    log.error('Failed to queue email', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}
