/**
 * Tombstones Admin API
 *
 * Manages GDPR Art.17 deletion records (tombstones).
 * Tombstones track deleted users for compliance auditing
 * and to prevent re-registration during retention period.
 *
 * Endpoints:
 * - GET /api/admin/tombstones: List all tombstones
 * - GET /api/admin/tombstones/:id: Get specific tombstone
 * - GET /api/admin/tombstones/stats: Get tombstone statistics
 * - POST /api/admin/tombstones/cleanup: Delete expired tombstones
 * - DELETE /api/admin/tombstones/:id: Force delete a tombstone
 * - POST /api/admin/tombstones/email-check: Whether an address was deleted (within retention)
 *
 * @see docs/architecture/pii-separation.md
 */

import { samlDrAll } from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import type { Context } from 'hono';
import {
  createErrorResponse,
  AR_ERROR_CODES,
  ensureDatabaseAdapter,
  findActiveEmailTombstone,
  getLogger,
  getTenantIdFromContext,
  refuseMachineOnExcludedTenant,
  resolveTenantAssignedDatabaseSourcesFromRegistry,
  type DatabaseSource,
  type Env,
} from '@authrim/ar-lib-core';
import { recordAdminOperationAudit } from '../../admin-operation-audit';

/**
 * Tombstone entity from database
 */
interface TombstoneRecord {
  id: string;
  tenant_id: string;
  email_blind_index: string | null;
  deleted_at: number;
  deleted_by: string | null;
  deletion_reason: string | null;
  retention_until: number;
  deletion_metadata: string | null;
}

type TombstoneTenantScope = 'tenant' | 'platform';

async function resolveTombstoneDatabases(
  c: Context<{ Bindings: Env }>,
  tenantId: string
): Promise<DatabaseSource[]> {
  return (
    await resolveTenantAssignedDatabaseSourcesFromRegistry(c.env, {
      tenantId,
      role: 'tenant_pii',
      dataRole: 'tenant_pii',
      maxStores: 32,
      concurrency: 4,
    })
  ).map((source) => source.source);
}

function resolveTombstoneTenantId(
  c: Context<{ Bindings: Env }>,
  scope: TombstoneTenantScope,
  explicitTenantId?: string
): string | undefined {
  if (scope === 'tenant') {
    return getTenantIdFromContext(c);
  }

  const candidates = [explicitTenantId, c.req.query('tenant_id'), c.req.header('X-Tenant-Id')];
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate.trim()) {
      return candidate.trim();
    }
  }

  return undefined;
}

/**
 * GET /api/admin/tombstones
 *
 * List tombstones with optional filters.
 *
 * Query Parameters:
 * - tenant_id: Filter by tenant
 * - deletion_reason: Filter by reason (user_request, admin_action, etc.)
 * - expired: Filter by expired status (true/false)
 * - page: Page number (default: 1)
 * - limit: Items per page (default: 20, max: 100)
 */
async function listTombstonesForScope(
  c: Context<{ Bindings: Env }>,
  scope: TombstoneTenantScope = 'tenant'
) {
  const tenantId = resolveTombstoneTenantId(c, scope);
  if (tenantId) {
    const refused = await refuseMachineOnExcludedTenant(c as never, tenantId);
    if (refused) return refused;
  }
  if (!tenantId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'tenant_id' },
    });
  }

  const adapters = (await resolveTombstoneDatabases(c, tenantId)).map((db, index) =>
    ensureDatabaseAdapter(db, `admin-tombstones:${index}`)
  );
  const deletionReason = c.req.query('deletion_reason');
  const expiredParam = c.req.query('expired');
  const page = Math.max(1, parseInt(c.req.query('page') ?? '1', 10));
  const limit = Math.min(100, Math.max(1, parseInt(c.req.query('limit') ?? '20', 10)));
  const offset = (page - 1) * limit;
  const now = Date.now();

  // Build query
  const conditions: string[] = ["erasure_kind = 'tombstone'"];
  const params: unknown[] = [];

  if (tenantId) {
    conditions.push('tenant_id = ?');
    params.push(tenantId);
  }

  if (deletionReason) {
    conditions.push('deletion_reason = ?');
    params.push(deletionReason);
  }

  if (expiredParam === 'true') {
    conditions.push('retention_until < ?');
    params.push(now);
  } else if (expiredParam === 'false') {
    conditions.push('retention_until >= ?');
    params.push(now);
  }

  const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : '';

  try {
    // Count total
    const countSql = `SELECT COUNT(*) as count FROM pii_erasure_tombstones ${whereClause}`;
    const countResults = await Promise.all(
      adapters.map((adapter) => adapter.queryOne<{ count: number }>(countSql, params))
    );
    const total = countResults.reduce((sum, row) => sum + (row?.count ?? 0), 0);

    // Get items
    const dataSql = `SELECT record_id AS id, tenant_id, email_blind_index, deleted_at, deleted_by, deletion_reason, retention_until, deletion_metadata_json AS deletion_metadata, created_at, updated_at FROM pii_erasure_tombstones ${whereClause} ORDER BY deleted_at DESC LIMIT ? OFFSET ?`;
    const shardRows = await Promise.all(
      adapters.map((adapter) =>
        adapter.query<TombstoneRecord>(dataSql, [...params, limit + offset, 0])
      )
    );
    const items = shardRows
      .flat()
      .sort((left, right) => right.deleted_at - left.deleted_at)
      .slice(offset, offset + limit)
      .map((row: TombstoneRecord) => ({
        id: row.id,
        tenant_id: row.tenant_id,
        has_email_blind_index: row.email_blind_index !== null,
        deleted_at: row.deleted_at,
        deleted_at_iso: new Date(row.deleted_at).toISOString(),
        deleted_by: row.deleted_by,
        deletion_reason: row.deletion_reason,
        retention_until: row.retention_until,
        retention_until_iso: new Date(row.retention_until).toISOString(),
        is_expired: row.retention_until < now,
        metadata: row.deletion_metadata ? safeJsonParse(row.deletion_metadata) : null,
      }));

    const totalPages = Math.ceil(total / limit);

    return c.json({
      items,
      pagination: {
        total,
        page,
        limit,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
      filters: {
        tenant_id: tenantId,
        deletion_reason: deletionReason ?? null,
        expired: expiredParam ?? null,
      },
    });
  } catch (error) {
    // Table may not exist yet
    return c.json({
      items: [],
      pagination: {
        total: 0,
        page,
        limit,
        totalPages: 0,
        hasNext: false,
        hasPrev: false,
      },
      note: 'pii_erasure_tombstones table may not exist yet. Run migrations first.',
    });
  }
}

export async function listTombstones(c: Context<{ Bindings: Env }>) {
  return listTombstonesForScope(c, 'tenant');
}

export async function listPlatformTombstones(c: Context<{ Bindings: Env }>) {
  return listTombstonesForScope(c, 'platform');
}

/**
 * GET /api/admin/tombstones/:id
 *
 * Get a specific tombstone by ID.
 */
async function getTombstoneForScope(
  c: Context<{ Bindings: Env }>,
  scope: TombstoneTenantScope = 'tenant'
) {
  const log = getLogger(c).module('TombstonesAPI');
  const tenantId = resolveTombstoneTenantId(c, scope);
  if (tenantId) {
    const refused = await refuseMachineOnExcludedTenant(c as never, tenantId);
    if (refused) return refused;
  }
  if (!tenantId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'tenant_id' },
    });
  }
  const adapters = (await resolveTombstoneDatabases(c, tenantId)).map((db, index) =>
    ensureDatabaseAdapter(db, `admin-tombstones:${index}`)
  );

  const id = c.req.param('id')!;
  if (!id) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  try {
    const rows = (
      await Promise.all(
        adapters.map((adapter) =>
          adapter.queryOne<TombstoneRecord>(
            "SELECT record_id AS id, tenant_id, email_blind_index, deleted_at, deleted_by, deletion_reason, retention_until, deletion_metadata_json AS deletion_metadata, created_at, updated_at FROM pii_erasure_tombstones WHERE erasure_kind = 'tombstone' AND record_id = ? AND tenant_id = ?",
            [id, tenantId]
          )
        )
      )
    ).filter((row): row is TombstoneRecord => row !== null);
    if (rows.length > 1) throw new Error('duplicate_tombstone_across_shards');
    const row = rows[0] ?? null;

    if (!row) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }

    const now = Date.now();

    return c.json({
      id: row.id,
      tenant_id: row.tenant_id,
      has_email_blind_index: row.email_blind_index !== null,
      deleted_at: row.deleted_at,
      deleted_at_iso: new Date(row.deleted_at).toISOString(),
      deleted_by: row.deleted_by,
      deletion_reason: row.deletion_reason,
      retention_until: row.retention_until,
      retention_until_iso: new Date(row.retention_until).toISOString(),
      is_expired: row.retention_until < now,
      days_until_expiry: Math.max(
        0,
        Math.ceil((row.retention_until - now) / (24 * 60 * 60 * 1000))
      ),
      metadata: row.deletion_metadata ? safeJsonParse(row.deletion_metadata) : null,
    });
  } catch (error) {
    log.error('getTombstone error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function getTombstone(c: Context<{ Bindings: Env }>) {
  return getTombstoneForScope(c, 'tenant');
}

export async function getPlatformTombstone(c: Context<{ Bindings: Env }>) {
  return getTombstoneForScope(c, 'platform');
}

/**
 * GET /api/admin/tombstones/stats
 *
 * Get tombstone statistics.
 *
 * Query Parameters:
 * - tenant_id: Filter by tenant (optional)
 */
async function getTombstoneStatsForScope(
  c: Context<{ Bindings: Env }>,
  scope: TombstoneTenantScope = 'tenant'
) {
  const tenantId = resolveTombstoneTenantId(c, scope);
  if (tenantId) {
    const refused = await refuseMachineOnExcludedTenant(c as never, tenantId);
    if (refused) return refused;
  }
  if (!tenantId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'tenant_id' },
    });
  }
  const adapters = (await resolveTombstoneDatabases(c, tenantId)).map((db, index) =>
    ensureDatabaseAdapter(db, `admin-tombstones:${index}`)
  );
  const now = Date.now();

  try {
    // Build base WHERE clause
    const baseCondition = "WHERE erasure_kind = 'tombstone' AND tenant_id = ?";
    const baseParams = [tenantId];

    // Total count
    const totalSql = `SELECT COUNT(*) as count FROM pii_erasure_tombstones ${baseCondition}`;
    const totalResults = await Promise.all(
      adapters.map((adapter) => adapter.queryOne<{ count: number }>(totalSql, baseParams))
    );
    const total = totalResults.reduce((sum, row) => sum + (row?.count ?? 0), 0);

    // Expired count
    const expiredCondition =
      "WHERE erasure_kind = 'tombstone' AND tenant_id = ? AND retention_until < ?";
    const expiredParams = [tenantId, now];
    const expiredSql = `SELECT COUNT(*) as count FROM pii_erasure_tombstones ${expiredCondition}`;
    const expiredResults = await Promise.all(
      adapters.map((adapter) => adapter.queryOne<{ count: number }>(expiredSql, expiredParams))
    );
    const expired = expiredResults.reduce((sum, row) => sum + (row?.count ?? 0), 0);

    // By reason
    const byReasonSql = `SELECT deletion_reason, COUNT(*) as count FROM pii_erasure_tombstones ${baseCondition} GROUP BY deletion_reason`;
    const byReasonResult = (
      await Promise.all(
        adapters.map((adapter) =>
          adapter.query<{ deletion_reason: string | null; count: number }>(byReasonSql, baseParams)
        )
      )
    ).flat();

    const byReason: Record<string, number> = {};
    for (const row of byReasonResult) {
      const reason = row.deletion_reason ?? 'unknown';
      byReason[reason] = (byReason[reason] ?? 0) + row.count;
    }

    const byTenant: Record<string, number> | null = { [tenantId]: total };

    // Recent deletions (last 30 days)
    const thirtyDaysAgo = now - 30 * 24 * 60 * 60 * 1000;
    const recentCondition =
      "WHERE erasure_kind = 'tombstone' AND tenant_id = ? AND deleted_at >= ?";
    const recentParams = [tenantId, thirtyDaysAgo];
    const recentSql = `SELECT COUNT(*) as count FROM pii_erasure_tombstones ${recentCondition}`;
    const recentResults = await Promise.all(
      adapters.map((adapter) => adapter.queryOne<{ count: number }>(recentSql, recentParams))
    );
    const recent = recentResults.reduce((sum, row) => sum + (row?.count ?? 0), 0);

    return c.json({
      total,
      expired,
      active: total - expired,
      recentDeletions: recent,
      byReason,
      byTenant,
      tenantId,
      note: 'Expired tombstones can be cleaned up with POST /api/admin/tombstones/cleanup',
    });
  } catch (error) {
    return c.json({
      total: 0,
      expired: 0,
      active: 0,
      recentDeletions: 0,
      byReason: {},
      byTenant: null,
      note: 'pii_erasure_tombstones table may not exist yet. Run migrations first.',
    });
  }
}

export async function getTombstoneStats(c: Context<{ Bindings: Env }>) {
  return getTombstoneStatsForScope(c, 'tenant');
}

export async function getPlatformTombstoneStats(c: Context<{ Bindings: Env }>) {
  return getTombstoneStatsForScope(c, 'platform');
}

/**
 * POST /api/admin/tombstones/cleanup
 *
 * Delete expired tombstones.
 *
 * Request Body (optional):
 * - tenant_id: Only cleanup for specific tenant
 * - dry_run: If true, only return count without deleting (default: false)
 */
async function cleanupTombstonesForScope(
  c: Context<{ Bindings: Env }>,
  scope: TombstoneTenantScope = 'tenant'
) {
  const log = getLogger(c).module('TombstonesAPI');

  let body: { tenant_id?: string; dry_run?: boolean } = {};
  try {
    body = await c.req.json();
  } catch {
    // No body is fine
  }

  const tenantId = resolveTombstoneTenantId(c, scope, body.tenant_id);
  if (tenantId) {
    const refused = await refuseMachineOnExcludedTenant(c as never, tenantId);
    if (refused) return refused;
  }
  if (!tenantId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'tenant_id' },
    });
  }
  const adapters = (await resolveTombstoneDatabases(c, tenantId)).map((db, index) =>
    ensureDatabaseAdapter(db, `admin-tombstones:${index}`)
  );
  const dryRun = body.dry_run ?? false;
  const now = Date.now();

  try {
    // Count expired tombstones
    const countCondition =
      "WHERE erasure_kind = 'tombstone' AND tenant_id = ? AND retention_until < ?";
    const countParams = [tenantId, now];
    const countSql = `SELECT COUNT(*) as count FROM pii_erasure_tombstones ${countCondition}`;
    const countResults = await Promise.all(
      adapters.map((adapter) => adapter.queryOne<{ count: number }>(countSql, countParams))
    );
    const toDelete = countResults.reduce((sum, row) => sum + (row?.count ?? 0), 0);

    if (dryRun) {
      return c.json({
        dryRun: true,
        expiredCount: toDelete,
        message: `${toDelete} expired tombstones would be deleted`,
        tenantId,
      });
    }

    if (toDelete === 0) {
      return c.json({
        dryRun: false,
        deletedCount: 0,
        message: 'No expired tombstones to cleanup',
        tenantId,
      });
    }

    // Delete expired tombstones
    const deleteCondition =
      "WHERE erasure_kind = 'tombstone' AND tenant_id = ? AND retention_until < ?";
    const deleteParams = [tenantId, now];
    const deleteSql = `DELETE FROM pii_erasure_tombstones ${deleteCondition}`;
    await samlDrAll(adapters.map((adapter) => adapter.execute(deleteSql, deleteParams)));

    return c.json({
      dryRun: false,
      deletedCount: toDelete,
      message: `${toDelete} expired tombstones deleted`,
      tenantId,
    });
  } catch (error) {
    log.error('cleanupTombstones error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function cleanupTombstones(c: Context<{ Bindings: Env }>) {
  return cleanupTombstonesForScope(c, 'tenant');
}

export async function cleanupPlatformTombstones(c: Context<{ Bindings: Env }>) {
  return cleanupTombstonesForScope(c, 'platform');
}

/**
 * DELETE /api/admin/tombstones/:id
 *
 * Force delete a specific tombstone.
 * Use with caution - this removes the deletion record.
 */
async function deleteTombstoneForScope(
  c: Context<{ Bindings: Env }>,
  scope: TombstoneTenantScope = 'tenant'
) {
  const log = getLogger(c).module('TombstonesAPI');
  const tenantId = resolveTombstoneTenantId(c, scope);
  if (tenantId) {
    const refused = await refuseMachineOnExcludedTenant(c as never, tenantId);
    if (refused) return refused;
  }
  if (!tenantId) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'tenant_id' },
    });
  }
  const adapters = (await resolveTombstoneDatabases(c, tenantId)).map((db, index) =>
    ensureDatabaseAdapter(db, `admin-tombstones:${index}`)
  );

  const id = c.req.param('id')!;
  if (!id) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'id' },
    });
  }

  try {
    // Check if exists
    const matches = (
      await Promise.all(
        adapters.map(async (adapter) => ({
          adapter,
          row: await adapter.queryOne<{ id: string }>(
            "SELECT record_id AS id FROM pii_erasure_tombstones WHERE erasure_kind = 'tombstone' AND record_id = ? AND tenant_id = ?",
            [id, tenantId]
          ),
        }))
      )
    ).filter((match) => match.row !== null);

    if (matches.length === 0) {
      return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND);
    }
    if (matches.length > 1) throw new Error('duplicate_tombstone_across_shards');

    // Delete
    await matches[0].adapter.execute(
      "DELETE FROM pii_erasure_tombstones WHERE erasure_kind = 'tombstone' AND record_id = ? AND tenant_id = ?",
      [id, tenantId]
    );

    return c.json({
      success: true,
      id,
      message: 'Tombstone deleted. Note: This removes the deletion audit trail.',
    });
  } catch (error) {
    log.error('deleteTombstone error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

export async function deleteTombstone(c: Context<{ Bindings: Env }>) {
  return deleteTombstoneForScope(c, 'tenant');
}

export async function deletePlatformTombstone(c: Context<{ Bindings: Env }>) {
  return deleteTombstoneForScope(c, 'platform');
}

/**
 * POST /api/admin/tombstones/email-check
 *
 * "Was this address deleted?": whether the tenant has a deletion record within its retention
 * for an address, made again from the address given (in the body, never the URL). The answer
 * carries when it was deleted and until when the record is kept, not which account it was.
 * Each check is written to the admin audit log, without the address.
 */
export async function checkTombstoneEmail(c: Context<{ Bindings: Env }>) {
  const log = getLogger(c).module('TombstonesAPI');
  const tenantId = getTenantIdFromContext(c);
  let email: unknown;
  try {
    email = (await c.req.json<{ email?: unknown }>())?.email;
  } catch {
    email = undefined;
  }
  if (typeof email !== 'string' || email.trim() === '' || email.length > 320) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_REQUIRED_FIELD, {
      variables: { field: 'email' },
    });
  }

  try {
    const tombstone = await findActiveEmailTombstone(c.env, { tenantId, email });
    await recordAdminOperationAudit(c, {
      action: 'tombstone.email_checked',
      resourceType: 'tombstone',
      resourceId: 'email',
      metadata: {
        deleted: tombstone !== null,
      },
    });
    return c.json(
      tombstone
        ? {
            deleted: true,
            deleted_at: new Date(tombstone.deleted_at).toISOString(),
            retention_until: new Date(tombstone.retention_until).toISOString(),
          }
        : { deleted: false }
    );
  } catch (error) {
    log.error('checkTombstoneEmail error', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

// =============================================================================
// Helper Functions
// =============================================================================

/**
 * Safely parse JSON, returning null on error
 */
function safeJsonParse(json: string): Record<string, unknown> | null {
  try {
    return JSON.parse(json) as Record<string, unknown>;
  } catch {
    return null;
  }
}
