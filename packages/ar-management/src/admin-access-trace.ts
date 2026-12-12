import {
  createLogReadAdapter,
  logCoverageHeaders,
  logDetailWindow,
  logPageRequest,
} from './log-read-adapter';
import { logQueryErrorResponse } from './log-archive-query';
/**
 * Admin Access Trace API
 *
 * Handlers for viewing permission check audit logs (access trace).
 */

import { Context } from 'hono';
import type { Env } from '@authrim/ar-lib-core';
import { createAuthContextFromHono, getTenantIdFromContext, getLogger } from '@authrim/ar-lib-core';

// =============================================================================
// Types
// =============================================================================

interface CorePermissionCheckAuditRow {
  id: string;
  tenant_id: string;
  event_category: string;
  event_type: string;
  result: string | null;
  actor_id: string | null;
  subject_id: string | null;
  client_id: string | null;
  method: string | null;
  reason_code: string | null;
  payload_json: string | null;
  created_at: number;
}

interface PermissionCheckPayload {
  permission?: string;
  permission_parsed?: unknown;
  allowed?: boolean | number;
  resolved_via?: unknown;
  final_decision?: string;
  reason?: string | null;
  api_key_id?: string | null;
}

const PERMISSION_CHECK_LOG_COLUMNS = [
  'id',
  'tenant_id',
  'event_category',
  'event_type',
  'result',
  'actor_id',
  'subject_id',
  'client_id',
  'request_id',
  'method',
  'reason_code',
  'payload_json',
  'event_at',
  'created_at',
] as const;

// =============================================================================
// Helper Functions
// =============================================================================

function parseJson<T>(value: string | null, defaultValue: T): T {
  if (!value) return defaultValue;
  try {
    return JSON.parse(value);
  } catch {
    return defaultValue;
  }
}

function rowToAccessTrace(row: CorePermissionCheckAuditRow) {
  const payload = parseJson<PermissionCheckPayload>(row.payload_json, {});
  const allowed =
    typeof payload.allowed === 'boolean'
      ? payload.allowed
      : typeof payload.allowed === 'number'
        ? payload.allowed === 1
        : row.result === 'allow';
  const resolvedVia = Array.isArray(payload.resolved_via) ? (payload.resolved_via as string[]) : [];
  return {
    id: row.id,
    subject_id: row.subject_id ?? '',
    permission: payload.permission ?? row.event_type,
    permission_parsed: payload.permission_parsed ?? null,
    allowed,
    resolved_via: resolvedVia,
    final_decision: payload.final_decision ?? row.method ?? (allowed ? 'allow' : 'deny'),
    reason: payload.reason !== undefined ? payload.reason : row.reason_code,
    api_key_id: payload.api_key_id !== undefined ? payload.api_key_id : row.actor_id,
    client_id: row.client_id,
    checked_at: Number(row.created_at),
  };
}

function aggregateResolvedVia(rows: Array<{ payload_json: string | null }>): Array<{
  resolved_via: string;
  count: number;
}> {
  const counts = new Map<string, number>();

  for (const row of rows) {
    const payload = parseJson<PermissionCheckPayload>(row.payload_json, {});
    const parsed = payload.resolved_via;
    const values = Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];

    for (const value of values) {
      const key = typeof value === 'string' ? value : JSON.stringify(value);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
  }

  return Array.from(counts.entries())
    .map(([resolved_via, count]) => ({ resolved_via, count }))
    .sort((a, b) => b.count - a.count);
}

// =============================================================================
// Handlers
// =============================================================================

/**
 * List access trace entries (permission check audit logs)
 */
export async function adminAccessTraceListHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const logRead = createLogReadAdapter({
      env: c.env,
      tenantId,
      dataset: 'core.core_audit_events',
      columns: PERMISSION_CHECK_LOG_COLUMNS,
      timestamp: { column: 'created_at', unit: 'seconds' },
      excludeRow: (row) => row.event_category !== 'permission_check',
      onCoverage: logCoverageHeaders(c),
      adapter: createAuthContextFromHono(c, tenantId).coreAdapter,
      page: logPageRequest(
        c,
        tenantId,
        Math.min(200, Math.max(1, Number.parseInt(c.req.query('limit') ?? '50', 10)))
      ),
    });
    const db = logRead.adapter;

    const {
      subject_id,
      permission,
      allowed,
      final_decision,
      start_time,
      end_time,
      page = '1',
      limit = '50',
    } = c.req.query();

    const pageNum = Math.max(1, parseInt(page));
    const limitNum = Math.min(200, Math.max(1, parseInt(limit)));
    const offset = (pageNum - 1) * limitNum;

    const whereClauses: string[] = ['tenant_id = ?', "event_category = 'permission_check'"];
    const params: unknown[] = [tenantId];

    if (subject_id) {
      whereClauses.push('subject_id = ?');
      params.push(subject_id);
    }

    if (permission) {
      whereClauses.push('event_type LIKE ?');
      params.push(`%${permission}%`);
    }

    if (allowed !== undefined) {
      whereClauses.push('result = ?');
      params.push(allowed === 'true' ? 'allow' : 'deny');
    }

    if (final_decision) {
      whereClauses.push('method = ?');
      params.push(final_decision);
    }

    if (start_time) {
      whereClauses.push('created_at >= ?');
      params.push(parseInt(start_time));
    }

    if (end_time) {
      whereClauses.push('created_at <= ?');
      params.push(parseInt(end_time));
    }

    const whereClause = ' WHERE ' + whereClauses.join(' AND ');

    // Get total count
    const countResult = await db.queryOne<{ count: number }>(
      `SELECT COUNT(*) as count FROM core_audit_events ${whereClause}`,
      params
    );
    const total = countResult?.count || 0;

    // Get entries
    const rows = await db.query<CorePermissionCheckAuditRow>(
      `SELECT * FROM core_audit_events ${whereClause} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
      [...params, limitNum, offset]
    );

    const entries = rows.map(rowToAccessTrace);

    if (logRead.pagination())
      return c.json({ entries, pagination: logRead.pagination(), coverage: logRead.coverage() });
    return c.json({
      coverage: logRead.coverage(),
      entries,
      pagination: {
        page: pageNum,
        limit: limitNum,
        total,
        total_pages: Math.ceil(total / limitNum),
      },
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    const log = getLogger(c).module('ADMIN-ACCESS-TRACE');
    log.error('Failed to list access trace entries', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to list access trace entries',
      },
      500
    );
  }
}

/**
 * Get access trace entry by ID
 */
export async function adminAccessTraceGetHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const logRead = createLogReadAdapter({
      env: c.env,
      tenantId,
      dataset: 'core.core_audit_events',
      columns: PERMISSION_CHECK_LOG_COLUMNS,
      timestamp: { column: 'created_at', unit: 'seconds' },
      excludeRow: (row) => row.event_category !== 'permission_check',
      onCoverage: logCoverageHeaders(c),
      adapter: createAuthContextFromHono(c, tenantId).coreAdapter,
      ...logDetailWindow(c),
    });
    const db = logRead.adapter;
    const entryId = c.req.param('id')!;

    const row = await db.queryOne<CorePermissionCheckAuditRow>(
      "SELECT * FROM core_audit_events WHERE tenant_id = ? AND event_category = 'permission_check' AND id = ?",
      [tenantId, entryId]
    );

    if (!row) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Access trace entry not found',
        },
        404
      );
    }

    return c.json({
      coverage: logRead.coverage(),
      entry: rowToAccessTrace(row),
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    const log = getLogger(c).module('ADMIN-ACCESS-TRACE');
    log.error('Failed to get access trace entry', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to get access trace entry',
      },
      500
    );
  }
}

/**
 * Get access trace statistics
 */
export async function adminAccessTraceStatsHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const logRead = createLogReadAdapter({
      env: c.env,
      tenantId,
      dataset: 'core.core_audit_events',
      columns: PERMISSION_CHECK_LOG_COLUMNS,
      timestamp: { column: 'created_at', unit: 'seconds' },
      excludeRow: (row) => row.event_category !== 'permission_check',
      onCoverage: logCoverageHeaders(c),
      adapter: createAuthContextFromHono(c, tenantId).coreAdapter,
    });
    const db = logRead.adapter;

    const { period = '24h' } = c.req.query();

    // Calculate cutoff time based on period
    let cutoffSeconds: number;
    switch (period) {
      case '1h':
        cutoffSeconds = 3600;
        break;
      case '6h':
        cutoffSeconds = 6 * 3600;
        break;
      case '24h':
        cutoffSeconds = 24 * 3600;
        break;
      case '7d':
        cutoffSeconds = 7 * 24 * 3600;
        break;
      case '30d':
        cutoffSeconds = 30 * 24 * 3600;
        break;
      default:
        cutoffSeconds = 24 * 3600;
    }

    const cutoffTime = Math.floor(Date.now() / 1000) - cutoffSeconds;

    // Get overall stats
    const totalStats = await db.queryOne<{
      total: number;
      allowed: number;
      denied: number;
    }>(
      `SELECT
        COUNT(*) as total,
        SUM(CASE WHEN result = 'allow' THEN 1 ELSE 0 END) as allowed,
        SUM(CASE WHEN result = 'deny' THEN 1 ELSE 0 END) as denied
      FROM core_audit_events
      WHERE tenant_id = ? AND event_category = 'permission_check' AND created_at >= ?`,
      [tenantId, cutoffTime]
    );

    // Get top denied permissions
    const topDenied = await db.query<{ permission: string; count: number }>(
      `SELECT event_type as permission, COUNT(*) as count
       FROM core_audit_events
       WHERE tenant_id = ? AND event_category = 'permission_check' AND created_at >= ? AND result = 'deny'
       GROUP BY event_type
       ORDER BY count DESC
       LIMIT 10`,
      [tenantId, cutoffTime]
    );

    // Get top subjects with denials
    const topDeniedSubjects = await db.query<{ subject_id: string; count: number }>(
      `SELECT subject_id, COUNT(*) as count
       FROM core_audit_events
       WHERE tenant_id = ? AND event_category = 'permission_check' AND created_at >= ? AND result = 'deny'
       GROUP BY subject_id
       ORDER BY count DESC
       LIMIT 10`,
      [tenantId, cutoffTime]
    );

    // Get resolution method distribution
    const resolutionRows = await db.query<{ payload_json: string | null }>(
      `SELECT payload_json
       FROM core_audit_events
       WHERE tenant_id = ? AND event_category = 'permission_check' AND created_at >= ?`,
      [tenantId, cutoffTime]
    );
    const resolutionStats = aggregateResolvedVia(resolutionRows);

    return c.json({
      coverage: logRead.coverage(),
      period,
      total: totalStats?.total || 0,
      allowed: totalStats?.allowed || 0,
      denied: totalStats?.denied || 0,
      allow_rate: totalStats?.total
        ? Math.round(((totalStats.allowed || 0) / totalStats.total) * 100)
        : 0,
      top_denied_permissions: topDenied,
      top_denied_subjects: topDeniedSubjects,
      resolution_distribution: resolutionStats,
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    const log = getLogger(c).module('ADMIN-ACCESS-TRACE');
    log.error('Failed to get access trace stats', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to get access trace stats',
      },
      500
    );
  }
}

/**
 * Get timeline data for charts
 */
export async function adminAccessTraceTimelineHandler(c: Context<{ Bindings: Env }>) {
  try {
    const tenantId = getTenantIdFromContext(c);
    const logRead = createLogReadAdapter({
      env: c.env,
      tenantId,
      dataset: 'core.core_audit_events',
      columns: PERMISSION_CHECK_LOG_COLUMNS,
      timestamp: { column: 'created_at', unit: 'seconds' },
      excludeRow: (row) => row.event_category !== 'permission_check',
      onCoverage: logCoverageHeaders(c),
      adapter: createAuthContextFromHono(c, tenantId).coreAdapter,
    });
    const db = logRead.adapter;

    const { period = '24h', granularity = 'hour' } = c.req.query();

    // Calculate cutoff and bucket size
    let cutoffSeconds: number;
    let bucketSize: number; // in seconds

    switch (period) {
      case '1h':
        cutoffSeconds = 3600;
        bucketSize = 300; // 5 minutes
        break;
      case '6h':
        cutoffSeconds = 6 * 3600;
        bucketSize = 1800; // 30 minutes
        break;
      case '24h':
        cutoffSeconds = 24 * 3600;
        bucketSize = granularity === 'minute' ? 60 : 3600;
        break;
      case '7d':
        cutoffSeconds = 7 * 24 * 3600;
        bucketSize = 6 * 3600; // 6 hours
        break;
      case '30d':
        cutoffSeconds = 30 * 24 * 3600;
        bucketSize = 24 * 3600; // 1 day
        break;
      default:
        cutoffSeconds = 24 * 3600;
        bucketSize = 3600;
    }

    const cutoffTime = Math.floor(Date.now() / 1000) - cutoffSeconds;

    // Get timeline data
    const timeline = await db.query<{
      bucket: number;
      total: number;
      allowed: number;
      denied: number;
    }>(
      `SELECT
        FLOOR(created_at / ?) * ? as bucket,
        COUNT(*) as total,
        SUM(CASE WHEN result = 'allow' THEN 1 ELSE 0 END) as allowed,
        SUM(CASE WHEN result = 'deny' THEN 1 ELSE 0 END) as denied
      FROM core_audit_events
      WHERE tenant_id = ? AND event_category = 'permission_check' AND created_at >= ?
      GROUP BY bucket
      ORDER BY bucket ASC`,
      [bucketSize, bucketSize, tenantId, cutoffTime]
    );

    return c.json({
      coverage: logRead.coverage(),
      period,
      granularity: bucketSize,
      data: timeline.map((row) => ({
        timestamp: row.bucket,
        total: row.total,
        allowed: row.allowed,
        denied: row.denied,
      })),
    });
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    const log = getLogger(c).module('ADMIN-ACCESS-TRACE');
    log.error('Failed to get access trace timeline', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to get access trace timeline',
      },
      500
    );
  }
}
