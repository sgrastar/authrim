import { LogQueryIncompleteError, logQueryErrorResponse } from '../../log-archive-query';
import {
  createLogReadAdapter,
  logDetailWindow,
  logPageRequest,
  logCoverageHeaders,
  logReadCostHeaders,
  type LogPageRequest,
  archiveEquals,
  blankFilter,
  MAX_FILTER_VALUES,
  queryValues,
} from '../../log-read-adapter';
/**
 * Admin Audit Log API
 *
 * Endpoints for viewing Admin operation audit logs (stored in DB_ADMIN).
 * These are separate from general audit logs (EndUser operations).
 *
 * Requires the admin:admin_audit:read permission.
 */

import { Hono } from 'hono';
import type { Context } from 'hono';
import type { Env, AdminAuthContext, AdminAuditLogEntry } from '@authrim/ar-lib-core';
import type { LogIcebergEquals } from '@authrim/ar-lib-core/services/log-iceberg-read';
import {
  AdminAuditLogRepository,
  createErrorResponse,
  AR_ERROR_CODES,
  getTenantIdFromContext,
  adminAuthMiddleware,
  ADMIN_PERMISSIONS,
  requireDedicatedAdminDatabaseAdapter,
  chunkForBoundParameters,
  getLogger,
  adminAuditDefaultViewConditions,
} from '@authrim/ar-lib-core';
import {
  auditAdminSensitiveRead,
  requireAdminPermissionOrElevationGrant,
} from '../../admin-elevation-access';
import { loadAdminAuditDetail } from '../../admin-shared';

// Define context type with adminAuth variable
type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;

// Create router
export const adminAuditRouter = new Hono<{
  Bindings: Env;
  Variables: { adminAuth?: AdminAuthContext };
}>();

// Apply admin authentication to all routes
adminAuditRouter.use(
  '*',
  adminAuthMiddleware({
    requirePermissions: [ADMIN_PERMISSIONS.ADMIN_AUDIT_READ],
  })
);

/** `end_date` given as a day (`2026-11-07`) rather than an instant. */
const DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
const AUDIT_RESULTS = new Set(['success', 'failure', 'error']);
const AUDIT_SEVERITIES = new Set(['debug', 'info', 'warn', 'error', 'critical']);

/**
 * `include_internal`: also the account lifecycle protocol's own records (intents, a deletion's
 * finalize), which every list, count and summary here leaves out by default so that one change
 * reads as one entry (audit-visibility.ts). `true` or `false`; anything else is refused (null).
 * `GET /:id` returns any record by its ID either way.
 */
function includeInternal(c: AdminContext): boolean | null {
  const value = c.req.query('include_internal');
  if (value === undefined || value === 'false') return false;
  return value === 'true' ? true : null;
}

function invalidIncludeInternal(c: AdminContext) {
  return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST, {
    extensions: { error_description: 'include_internal must be true or false.' },
  });
}

/** The default view's conditions as SQL appended to a WHERE (none with `include_internal`). */
function defaultViewSql(include: boolean): { sql: string; params: string[] } {
  if (include) return { sql: '', params: [] };
  const hidden = adminAuditDefaultViewConditions();
  return { sql: ` AND ${hidden.conditions.join(' AND ')}`, params: hidden.params };
}

/**
 * Helper to get DB_ADMIN adapter
 */
function getAdminLogRead(
  c: AdminContext,
  page?: LogPageRequest,
  equals?: LogIcebergEquals,
  /** Only the activity list reports what its read cost (as response headers). */
  reportReadCost = false
) {
  return createLogReadAdapter({
    env: c.env,
    tenantId: getTenantIdFromContext(c),
    adapter: requireDedicatedAdminDatabaseAdapter(c.env, 'admin-management'),
    dataset: 'admin.admin_audit_log',
    onCoverage: logCoverageHeaders(c),
    ...(reportReadCost ? { onReadCost: logReadCostHeaders(c) } : {}),
    page,
    ...(equals && Object.keys(equals).length ? { equals } : {}),
    ...(c.req.param('id') ? logDetailWindow(c) : {}),
  });
}
/**
 * An archive listing is paged by cursor and shows no total, and counting it would read the whole
 * window, so the count is skipped; a view that is not cursor-paged still gets one.
 */
async function searchAuditLogsPaged(
  auditRepo: AdminAuditLogRepository,
  logRead: ReturnType<typeof getAdminLogRead>,
  filters: Parameters<AdminAuditLogRepository['searchAuditLogs']>[0],
  page: number,
  limit: number
) {
  const logs = await auditRepo.searchAuditLogs(filters, { page, limit, includeTotal: false });
  return logRead.pagination() ? logs : auditRepo.searchAuditLogs(filters, { page, limit });
}

function getAdminAdapter(c: AdminContext) {
  return getAdminLogRead(c).adapter;
}

function getMetadataString(
  metadata: Record<string, unknown> | null | undefined,
  key: string
): string | null {
  const value = metadata?.[key];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function buildAuditActorView(
  log: AdminAuditLogEntry,
  adminUserName?: string | null
): Record<string, unknown> {
  const metadata = log.metadata;
  const metadataActorType = getMetadataString(metadata, 'admin_actor_type');
  const machinePrincipalId = getMetadataString(metadata, 'admin_machine_principal_id');

  if (metadataActorType === 'agent') {
    const actorId = getMetadataString(metadata, 'admin_actor_id');
    const clientId = getMetadataString(metadata, 'admin_agent_client_id');
    return {
      actor_type: 'agent',
      actor_id: actorId,
      actor_display_name: clientId || actorId || 'Agent',
      delegator_id: getMetadataString(metadata, 'admin_delegator_id') || log.admin_user_id,
      agent_client_id: clientId,
      agent_mode: getMetadataString(metadata, 'admin_agent_mode'),
      agent_assurance: getMetadataString(metadata, 'admin_agent_assurance'),
      agent_grant_id: getMetadataString(metadata, 'admin_agent_grant_id'),
      agent_grant_generation: metadata?.admin_agent_grant_generation ?? null,
      agent_consent_version: metadata?.admin_agent_consent_version ?? null,
      agent_correlation_id: getMetadataString(metadata, 'admin_agent_correlation_id'),
    };
  }

  if (metadataActorType === 'machine' || machinePrincipalId) {
    const clientId = getMetadataString(metadata, 'admin_machine_client_id');
    const principalType = getMetadataString(metadata, 'admin_machine_principal_type');
    const actorId =
      getMetadataString(metadata, 'admin_actor_id') ||
      machinePrincipalId ||
      log.admin_user_id ||
      null;

    return {
      actor_type: 'machine',
      actor_id: actorId,
      actor_display_name: clientId || actorId || 'Machine',
      machine_principal_id: machinePrincipalId || actorId,
      machine_principal_type: principalType,
      machine_credential_id: getMetadataString(metadata, 'admin_machine_credential_id'),
      machine_client_id: clientId,
      machine_client_auth_method: getMetadataString(metadata, 'admin_machine_client_auth_method'),
    };
  }

  // A principal recorded by ID only (a deferred operation): its kind was not kept.
  if (metadataActorType === 'unrecorded') {
    const actorId = getMetadataString(metadata, 'admin_actor_id');
    return {
      actor_type: 'unrecorded',
      actor_id: actorId,
      actor_display_name: actorId || 'Unknown principal',
    };
  }

  if (metadataActorType === 'system' || log.admin_user_id === 'system') {
    return {
      actor_type: 'system',
      actor_id: getMetadataString(metadata, 'admin_actor_id') || 'system',
      actor_display_name: 'System',
    };
  }

  return {
    actor_type: 'admin_user',
    actor_id: getMetadataString(metadata, 'admin_actor_id') || log.admin_user_id,
    actor_display_name: log.admin_email || adminUserName || log.admin_user_id || 'Admin user',
  };
}

/**
 * Names of the admins behind a page of audit rows, keyed by admin id. Each distinct id is looked up
 * once, in as few statements as D1's bound-parameter limit allows.
 */
export async function loadAdminUserNames(
  adapter: { query<T>(sql: string, params?: unknown[]): Promise<T[]> },
  tenantId: string,
  adminUserIds: readonly (string | null | undefined)[]
): Promise<Map<string, string | null>> {
  const ids = [...new Set(adminUserIds.filter((id): id is string => !!id))];
  const names = new Map<string, string | null>();
  for (const chunk of chunkForBoundParameters(ids, 1)) {
    const rows = await adapter.query<{ id: string; name: string | null }>(
      `SELECT id,name FROM admin_users WHERE tenant_id=? AND id IN (${chunk.map(() => '?').join(',')})`,
      [tenantId, ...chunk]
    );
    for (const row of rows) names.set(row.id, row.name);
  }
  return names;
}

/**
 * GET /api/admin/admin-audit-log
 * List Admin audit log entries with pagination and filtering
 */
export async function listAdminAuditLogs(c: AdminContext, reportReadCost = false) {
  try {
    // The archive columns these filters name are written from the same entry as the row, so the
    // reader can drop non-matching rows before decrypting them. The SQL filters still apply.
    const filterValues = (name: string) => {
      const values = queryValues(c, name);
      return values.length ? values : undefined;
    };
    const queryEquals = (name: string) => {
      const value = c.req.query(name);
      return value ? [value] : undefined;
    };
    const actionValues = filterValues('action');
    const resultValues = filterValues('result');
    const severityValues = filterValues('severity');
    const tooMany = [actionValues, resultValues, severityValues].some(
      (values) => (values?.length ?? 0) > MAX_FILTER_VALUES
    );
    const badEnum =
      resultValues?.some((value) => !AUDIT_RESULTS.has(value)) ||
      severityValues?.some((value) => !AUDIT_SEVERITIES.has(value));
    const blank = ['action', 'result', 'severity'].some((name) => blankFilter(c, name));
    if (tooMany || badEnum || blank) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_INVALID_REQUEST, {
        extensions: { error_description: 'Invalid action, result or severity filter.' },
      });
    }
    const include = includeInternal(c);
    if (include === null) return invalidIncludeInternal(c);
    const logRead = getAdminLogRead(
      c,
      logPageRequest(
        c,
        getTenantIdFromContext(c),
        Math.min(Number(c.req.query('limit') || 50), 100)
      ),
      archiveEquals({
        subject_id: queryEquals('admin_user_id'),
        action: actionValues,
        resource_id: queryEquals('resource_id'),
        result: resultValues,
        severity: severityValues,
      }),
      reportReadCost
    );
    const adapter = logRead.adapter;
    const auditRepo = new AdminAuditLogRepository(adapter);
    const tenantId = getTenantIdFromContext(c);

    // Parse query parameters
    const page = parseInt(c.req.query('page') || '1', 10);
    const limit = Math.min(parseInt(c.req.query('limit') || '50', 10), 100);
    const adminUserId = c.req.query('admin_user_id');
    const action = actionValues;
    const resourceType = c.req.query('resource_type');
    const resourceId = c.req.query('resource_id');
    const result = resultValues as ('success' | 'failure' | 'error')[] | undefined;
    const severity = severityValues as
      | ('debug' | 'info' | 'warn' | 'error' | 'critical')[]
      | undefined;
    const startDate = c.req.query('start_date');
    const endDate = c.req.query('end_date');

    // Parse date filters
    let startTimestamp: number | undefined;
    let endTimestamp: number | undefined;

    if (startDate) {
      const parsed = Date.parse(startDate);
      if (!isNaN(parsed)) {
        startTimestamp = parsed;
      }
    }
    if (endDate) {
      const parsed = Date.parse(endDate);
      if (!isNaN(parsed)) {
        // A date alone includes that whole day; a timestamp is the inclusive end itself.
        endTimestamp = DATE_ONLY.test(endDate) ? parsed + 24 * 60 * 60 * 1000 - 1 : parsed;
      }
    }

    const auditFilters = {
      tenant_id: tenantId,
      admin_user_id: adminUserId,
      action,
      resource_type: resourceType,
      resource_id: resourceId,
      result,
      severity,
      from_timestamp: startTimestamp,
      to_timestamp: endTimestamp,
      include_internal: include,
    };
    const logs = await searchAuditLogsPaged(auditRepo, logRead, auditFilters, page, limit);

    // Enrich with admin user info if available
    const metadataAdapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-audit-metadata');
    // One lookup per distinct admin (chunked to D1's bound-parameter limit), not one per row: a
    // page of rows fired as parallel queries overruns the adapter's admission queue.
    const adminNames = await loadAdminUserNames(
      metadataAdapter,
      tenantId,
      logs.items.map((log) => log.admin_user_id)
    );
    const enrichedItems = logs.items.map((log) => {
      const adminUserName = (log.admin_user_id && adminNames.get(log.admin_user_id)) || null;
      return {
        ...log,
        admin_user_name: adminUserName,
        ...buildAuditActorView(log, adminUserName),
      };
    });

    const archivePage = logRead.pagination();
    if (archivePage)
      return c.json({
        items: enrichedItems,
        pagination: archivePage,
        coverage: logRead.coverage(),
      });
    return c.json({
      items: enrichedItems,
      total: logs.total,
      page: logs.page,
      limit: logs.limit,
      totalPages: logs.totalPages,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    // The response only says AR900001, so keep the cause where an operator can find it (no row data).
    getLogger(c as unknown as Context<{ Bindings: Env }>)
      .module('ADMIN-AUDIT-LOG')
      .error('List failed', {}, error instanceof Error ? error : new Error(String(error)));
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

adminAuditRouter.get('/', (c) => listAdminAuditLogs(c, true));

/**
 * GET /api/admin/admin-audit-log/:id
 * Get Admin audit log entry details
 */
adminAuditRouter.get('/:id', async (c) => {
  try {
    const adapter = getAdminAdapter(c);
    const auditRepo = new AdminAuditLogRepository(adapter);
    const metadataAdapter = requireDedicatedAdminDatabaseAdapter(c.env, 'admin-audit-metadata');
    const tenantId = getTenantIdFromContext(c);

    const id = c.req.param('id');
    const logRecord = await auditRepo.getAuditLogWithDetailReference(id);

    if (!logRecord) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    const access = await requireAdminPermissionOrElevationGrant(c as AdminContext, {
      directPermission: ADMIN_PERMISSIONS.ADMIN_AUDIT_DETAIL_READ,
      requestSurface: 'admin_audit',
      requestedAction: 'detail_read',
      resourceClass: 'admin_audit_detail',
      resourceIds: [id, logRecord.detailArtifactId, logRecord.detailObjectCatalogId],
      detailClass: 'before_after_metadata',
      targetAudience: 'admin_api',
    });
    if (access instanceof Response) {
      return access;
    }
    const detail = await loadAdminAuditDetail(c, tenantId, id);
    if (logRecord.detailObjectCatalogId && !detail) throw new LogQueryIncompleteError();
    const log = detail
      ? {
          ...logRecord.entry,
          before: detail.before,
          after: detail.after,
          metadata: {
            ...(detail.metadata ?? {}),
            ...(logRecord.entry.metadata ?? {}),
          },
        }
      : logRecord.entry;

    // Enrich with admin user info
    let adminUser: {
      id: string;
      email: string;
      name: string | null;
    } | null = null;

    if (log.admin_user_id) {
      const user = await metadataAdapter.queryOne<{
        id: string;
        name: string | null;
        email: string;
      }>('SELECT id,name,email FROM admin_users WHERE tenant_id=? AND id=?', [
        tenantId,
        log.admin_user_id,
      ]);
      if (user) {
        adminUser = {
          id: user.id,
          email: user.email,
          name: user.name,
        };
      }
    }

    await auditAdminSensitiveRead(c as AdminContext, access, {
      action: 'admin_audit.detail_read',
      resourceType: 'admin_audit_log',
      resourceId: id,
      metadata: {
        target_admin_user_id: log.admin_user_id,
      },
    });

    // Return log with enriched admin user info
    return c.json({
      ...log,
      admin_user: adminUser,
      ...buildAuditActorView(log, adminUser?.name ?? null),
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * GET /api/admin/admin-audit-log/actions
 * List all unique action types in audit log
 */
adminAuditRouter.get('/actions/list', async (c) => {
  try {
    const include = includeInternal(c);
    if (include === null) return invalidIncludeInternal(c);
    const adapter = getAdminAdapter(c);
    const tenantId = getTenantIdFromContext(c);
    const view = defaultViewSql(include);

    // Query distinct actions (those the list can show)
    const result = await adapter.query<{ action: string }>(
      `SELECT DISTINCT action FROM admin_audit_log WHERE tenant_id = ?${view.sql} ORDER BY action ASC`,
      [tenantId, ...view.params]
    );

    const actions = result.map((r) => r.action);

    return c.json({
      items: actions,
      total: actions.length,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * GET /api/admin/admin-audit-log/resource-types
 * List all unique resource types in audit log
 */
adminAuditRouter.get('/resource-types/list', async (c) => {
  try {
    const include = includeInternal(c);
    if (include === null) return invalidIncludeInternal(c);
    const adapter = getAdminAdapter(c);
    const tenantId = getTenantIdFromContext(c);
    const view = defaultViewSql(include);

    // Query distinct resource types (of the rows the list can show)
    const result = await adapter.query<{ resource_type: string }>(
      `SELECT DISTINCT resource_type FROM admin_audit_log WHERE tenant_id = ? AND resource_type IS NOT NULL${view.sql} ORDER BY resource_type ASC`,
      [tenantId, ...view.params]
    );

    const resourceTypes = result.map((r) => r.resource_type);

    return c.json({
      items: resourceTypes,
      total: resourceTypes.length,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * GET /api/admin/admin-audit-log/stats
 * Get audit log statistics
 */
adminAuditRouter.get('/stats/summary', async (c) => {
  try {
    const include = includeInternal(c);
    if (include === null) return invalidIncludeInternal(c);
    const adapter = getAdminAdapter(c);
    const tenantId = getTenantIdFromContext(c);
    // Counted over the rows the list shows.
    const view = defaultViewSql(include);

    // Get time range (default: last 7 days)
    const days = parseInt(c.req.query('days') || '7', 10);
    const startTimestamp = Date.now() - days * 24 * 60 * 60 * 1000;

    // Total entries
    const totalResult = await adapter.queryOne<{ count: number }>(
      `SELECT COUNT(*) as count FROM admin_audit_log WHERE tenant_id = ?${view.sql}`,
      [tenantId, ...view.params]
    );

    // Entries in time range
    const recentResult = await adapter.queryOne<{ count: number }>(
      `SELECT COUNT(*) as count FROM admin_audit_log WHERE tenant_id = ? AND created_at >= ?${view.sql}`,
      [tenantId, startTimestamp, ...view.params]
    );

    // Success/failure breakdown
    const resultBreakdown = await adapter.query<{ result: string; count: number }>(
      `SELECT result, COUNT(*) as count FROM admin_audit_log WHERE tenant_id = ? AND created_at >= ?${view.sql} GROUP BY result`,
      [tenantId, startTimestamp, ...view.params]
    );

    // Severity breakdown
    const severityBreakdown = await adapter.query<{ severity: string; count: number }>(
      `SELECT severity, COUNT(*) as count FROM admin_audit_log WHERE tenant_id = ? AND created_at >= ?${view.sql} GROUP BY severity`,
      [tenantId, startTimestamp, ...view.params]
    );

    // Top actions
    const topActions = await adapter.query<{ action: string; count: number }>(
      `SELECT action, COUNT(*) as count FROM admin_audit_log WHERE tenant_id = ? AND created_at >= ?${view.sql} GROUP BY action ORDER BY count DESC LIMIT 10`,
      [tenantId, startTimestamp, ...view.params]
    );

    // Active admins
    const activeAdmins = await adapter.query<{
      admin_user_id: string;
      admin_email: string;
      count: number;
    }>(
      `SELECT admin_user_id, admin_email, COUNT(*) as count FROM admin_audit_log WHERE tenant_id = ? AND created_at >= ? AND admin_user_id IS NOT NULL${view.sql} GROUP BY admin_user_id, admin_email ORDER BY count DESC LIMIT 10`,
      [tenantId, startTimestamp, ...view.params]
    );

    return c.json({
      total_entries: totalResult?.count ?? 0,
      recent_entries: recentResult?.count ?? 0,
      time_range_days: days,
      result_breakdown: resultBreakdown.reduce(
        (acc, r) => ({ ...acc, [r.result]: r.count }),
        {} as Record<string, number>
      ),
      severity_breakdown: severityBreakdown.reduce(
        (acc, s) => ({ ...acc, [s.severity]: s.count }),
        {} as Record<string, number>
      ),
      top_actions: topActions,
      most_active_admins: activeAdmins.map((a) => ({
        admin_user_id: a.admin_user_id,
        admin_email: a.admin_email,
        action_count: a.count,
      })),
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

/**
 * GET /api/admin/admin-audit-log/user/:userId
 * Get audit log entries for a specific admin user
 */
adminAuditRouter.get('/user/:userId', async (c) => {
  try {
    const include = includeInternal(c);
    if (include === null) return invalidIncludeInternal(c);
    const logRead = getAdminLogRead(
      c,
      logPageRequest(
        c,
        getTenantIdFromContext(c),
        Math.min(Number(c.req.query('limit') || 50), 100)
      ),
      archiveEquals({ subject_id: [c.req.param('userId')] })
    );
    const adapter = logRead.adapter;
    const auditRepo = new AdminAuditLogRepository(adapter);
    const tenantId = getTenantIdFromContext(c);

    const userId = c.req.param('userId');
    const page = parseInt(c.req.query('page') || '1', 10);
    const limit = Math.min(parseInt(c.req.query('limit') || '50', 10), 100);

    const logs = await searchAuditLogsPaged(
      auditRepo,
      logRead,
      { tenant_id: tenantId, admin_user_id: userId, include_internal: include },
      page,
      limit
    );

    const archivePage = logRead.pagination();
    if (archivePage)
      return c.json({ items: logs.items, pagination: archivePage, coverage: logRead.coverage() });
    return c.json({
      items: logs.items,
      total: logs.total,
      page: logs.page,
      limit: logs.limit,
      totalPages: logs.totalPages,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

export default adminAuditRouter;
