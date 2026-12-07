import { LogQueryIncompleteError, logQueryErrorResponse } from '../../log-archive-query';
import {
  createLogReadAdapter,
  logCoverageHeaders,
  logDetailWindow,
  logPageRequest,
  readLogProtectedDetail,
} from '../../log-read-adapter';
import { Hono } from 'hono';
import type { Context } from 'hono';
import type { AdminAuthContext, Env } from '@authrim/ar-lib-core';
import {
  adminAuthMiddleware,
  ADMIN_PERMISSIONS,
  AR_ERROR_CODES,
  createAuthContextFromHono,
  createErrorResponse,
  getTenantIdFromContext,
} from '@authrim/ar-lib-core';
import {
  auditAdminSensitiveRead,
  requireAdminPermissionOrElevationGrant,
} from '../../admin-elevation-access';

type AdminContext = Context<{ Bindings: Env; Variables: { adminAuth?: AdminAuthContext } }>;

interface OperationalLogSummaryRow {
  id: string;
  tenant_id: string;
  subject_type: string;
  subject_id: string;
  actor_id: string;
  action: string;
  request_id: string | null;
  created_at: number;
  expires_at: number;
  detail_object_catalog_id: string | null;
}

function getCoreAdapter(c: AdminContext) {
  const tenantId = getTenantIdFromContext(c);
  // Hono's Variables generic is invariant; this helper only consumes the shared Env bindings.
  return createAuthContextFromHono(c as unknown as Context<{ Bindings: Env }>, tenantId)
    .coreAdapter;
}

function getLogRead(c: AdminContext, list = false) {
  const tenantId = getTenantIdFromContext(c);
  return createLogReadAdapter({
    env: c.env,
    tenantId,
    dataset: 'core.operational_logs',
    onCoverage: logCoverageHeaders(c),
    adapter: getCoreAdapter(c),
    ...(list
      ? {
          page: logPageRequest(
            c,
            tenantId,
            Math.max(1, Math.min(Number(c.req.query('limit') || 50), 100)),
            new Set<string>()
          ),
        }
      : logDetailWindow(c)),
  });
}

export const operationalLogsRouter = new Hono<{
  Bindings: Env;
  Variables: { adminAuth?: AdminAuthContext };
}>();

operationalLogsRouter.use(
  '*',
  adminAuthMiddleware({
    requirePermissions: [ADMIN_PERMISSIONS.OPERATIONAL_LOGS_READ],
  })
);

operationalLogsRouter.get('/', async (c) => {
  try {
    const logRead = getLogRead(c, true);
    const adapter = logRead.adapter;
    const tenantId = getTenantIdFromContext(c);
    const subjectType = c.req.query('subject_type');
    const subjectId = c.req.query('subject_id');
    const action = c.req.query('action');
    const actorId = c.req.query('actor_id');
    const limit = Math.max(1, Math.min(parseInt(c.req.query('limit') || '50', 10), 100));

    const conditions = ['tenant_id = ?', 'expires_at > ?'];
    const bindings: Array<string | number> = [tenantId, Math.floor(Date.now() / 1000)];

    if (subjectType) {
      conditions.push('subject_type = ?');
      bindings.push(subjectType);
    }
    if (subjectId) {
      conditions.push('subject_id = ?');
      bindings.push(subjectId);
    }
    if (action) {
      conditions.push('action = ?');
      bindings.push(action);
    }
    if (actorId) {
      conditions.push('actor_id = ?');
      bindings.push(actorId);
    }

    bindings.push(limit);

    const rows = await adapter.query<OperationalLogSummaryRow>(
      `SELECT id, tenant_id, subject_type, subject_id, actor_id, action, request_id, created_at, expires_at, detail_object_catalog_id
       FROM operational_logs
       WHERE ${conditions.join(' AND ')}
       ORDER BY created_at DESC
       LIMIT ?`,
      bindings
    );

    return c.json({
      coverage: logRead.coverage(),
      items: rows.map((row) => ({
        id: row.id,
        tenant_id: row.tenant_id,
        subject_type: row.subject_type,
        subject_id: row.subject_id,
        actor_id: row.actor_id,
        action: row.action,
        request_id: row.request_id,
        created_at: row.created_at,
        expires_at: row.expires_at,
        has_detail: !!row.detail_object_catalog_id,
      })),
      ...(logRead.pagination() ? { pagination: logRead.pagination() } : { total: rows.length }),
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

operationalLogsRouter.get('/:id', async (c) => {
  try {
    const id = c.req.param('id');
    const access = await requireAdminPermissionOrElevationGrant(c as AdminContext, {
      directPermission: ADMIN_PERMISSIONS.OPERATIONAL_LOGS_DETAIL_READ,
      requestSurface: 'operational_logs',
      requestedAction: 'detail_read',
      resourceClass: 'operational_log_detail',
      resourceIds: [id],
      detailClass: 'reason_detail',
      targetAudience: 'admin_api',
    });
    if (access instanceof Response) {
      return access;
    }
    const read = getLogRead(c);
    const tenantId = getTenantIdFromContext(c);
    const row = await read.adapter.queryOne<OperationalLogSummaryRow>(
      'SELECT * FROM operational_logs WHERE tenant_id=? AND id=?',
      [tenantId, id]
    );
    const detail = row
      ? await readLogProtectedDetail(c.env, {
          tenantId,
          sourceDataset: 'core.operational_logs',
          eventId: id,
        })
      : null;
    if (row && typeof detail?.reason_detail !== 'string') throw new LogQueryIncompleteError();
    const entry = row
      ? { ...row, encryption_key_version: 0, reason_detail: detail?.reason_detail as string }
      : null;

    if (!entry) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    await auditAdminSensitiveRead(c as AdminContext, access, {
      action: 'operational_log.detail_read',
      resourceType: 'operational_log',
      resourceId: id,
      metadata: {
        subject_type: entry.subject_type,
        subject_id: entry.subject_id,
        request_id: entry.request_id,
      },
    });

    return c.json({ ...entry, coverage: read.coverage() });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
});

export default operationalLogsRouter;
