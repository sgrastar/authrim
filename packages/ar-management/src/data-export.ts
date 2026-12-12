/**
 * Data Portability API (GDPR Article 20)
 *
 * Provides endpoints for users to export their personal data
 * in a structured, commonly used, and machine-readable format.
 *
 * Implements hybrid processing:
 * - Synchronous export for small data (< threshold KB)
 * - Asynchronous export for large data (returns request ID, processes via Queue)
 *
 * Endpoints:
 * - POST /api/user/data-export - Request data export
 * - GET /api/user/data-export/:id - Check export status
 * - GET /api/user/data-export/:id/download - Download exported data
 */

import { Context } from 'hono';
import type {
  Env,
  DatabaseAdapter,
  DataExportRequest,
  DataExportSection,
  DataExportFormat,
  ExportedUserData,
  Session,
} from '@authrim/ar-lib-core';
import {
  createAccountAuthContextFromHono,
  createPIIContextFromHono,
  ensureDatabaseAdapter,
  isD1DatabaseLike,
  listObjectCatalogObjects,
  getTenantIdFromContext,
  introspectTokenFromContext,
  introspectedTokenClient,
  resolveIntrospectedAccountUserId,
  getSessionStoreBySessionId,
  getSessionRevocationStore,
  isShardedSessionId,
  getConsentDataExportEnabled,
  getConsentDataExportSyncThresholdKB,
  getLogger,
  resolveAccountDataContext,
  resolveAccountDataContextFromHono,
  CanonicalRuntimeUserStore,
  type ObjectCatalogListResult,
  type ObjectCatalogPhysicalRecord,
  type ObjectRepresentation,
} from '@authrim/ar-lib-core';
import {
  loadCatalogObjectArtifact,
  loadCatalogObjectRepresentation,
} from '@authrim/ar-lib-core/services/object-artifact-store';
import { requireAccountSession } from './account-page';
import { materializeEncryptedObjectArtifact } from './object-artifact-materialization';

// Default export sections
const ALL_SECTIONS: DataExportSection[] = [
  'profile',
  'consents',
  'sessions',
  'audit_log',
  'passkeys',
  'screen_responses',
];

const CONSENT_HISTORY_EXPORT_PAGE_SIZE = 500;
const CONSENT_HISTORY_EXPORT_MAX_PAGES = 200;

function parseExportNames(value: string | null): string[] {
  try {
    const parsed: unknown = JSON.parse(value ?? '[]');
    return Array.isArray(parsed)
      ? parsed.filter((name): name is string => typeof name === 'string')
      : [];
  } catch {
    return [];
  }
}

function parseExportRecord(value: string | null): Record<string, unknown> | null {
  if (!value) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

const DATA_EXPORT_DOWNLOAD_TTL_MS = 24 * 60 * 60 * 1000;
const DATA_EXPORT_PROCESS_BATCH_LIMIT = 3;
const DATA_EXPORT_SHARD_PAGE_LIMIT = 25;
const DATA_EXPORT_SHARD_CURSOR_KEY = 'jobs:data-export:account-source-cursor';
type ExportArtifactFormat = DataExportFormat;

interface ExportArtifactManifestObject {
  format: ExportArtifactFormat | null;
  representation: ObjectRepresentation;
  objectKind: 'single' | 'manifest' | 'chunk';
  objectIndex: number;
  totalBytes?: number | null;
  checksumSha256?: string | null;
  downloadUrl?: string;
  chunkUrl?: string;
}

interface ExportArtifactManifestResponse {
  artifactId: string;
  requestId: string;
  status: string;
  defaultFormat: ExportArtifactFormat;
  availableFormats: ExportArtifactFormat[];
  objectClass: string;
  expiresAt?: number | null;
  createdAt: number;
  objects: ExportArtifactManifestObject[];
}

interface PendingDataExportRow {
  id: string;
  tenant_id: string;
  user_id: string;
  status: 'pending' | 'processing';
  format: DataExportFormat;
  include_sections: string;
  requested_at: number;
}

async function resolveExportAccountCore(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  userId: string
) {
  await resolveAccountDataContextFromHono(c, userId);
  return createAccountAuthContextFromHono(c, tenantId);
}

function buildDataExportObjectKey(
  tenantId: string,
  requestId: string,
  format: DataExportFormat
): string {
  return `exports/${tenantId}/data-export/${requestId}/artifact.${format === 'csv' ? 'csv' : 'json'}`;
}

function escapeCsvCell(value: string): string {
  const trimmed = value.trimStart();
  const safeValue =
    trimmed.startsWith('=') ||
    trimmed.startsWith('+') ||
    trimmed.startsWith('@') ||
    /^-\D/.test(trimmed) ||
    /^[\t\r]/.test(value)
      ? `'${value}`
      : value;
  if (/[",\n\r]/.test(safeValue)) {
    return `"${safeValue.replace(/"/g, '""')}"`;
  }
  return safeValue;
}

function flattenCsvRows(
  rows: string[][],
  section: string,
  itemIndex: number | null,
  fieldPath: string,
  value: unknown
): void {
  if (value === undefined || value === null) {
    rows.push([section, itemIndex === null ? '' : String(itemIndex), fieldPath, '']);
    return;
  }

  if (Array.isArray(value)) {
    if (value.length === 0) {
      rows.push([section, itemIndex === null ? '' : String(itemIndex), fieldPath, '']);
      return;
    }
    value.forEach((entry, index) => {
      const nextPath = `${fieldPath}[${index}]`;
      flattenCsvRows(rows, section, itemIndex, nextPath, entry);
    });
    return;
  }

  if (typeof value === 'object') {
    for (const [key, nestedValue] of Object.entries(value as Record<string, unknown>)) {
      const nextPath = fieldPath ? `${fieldPath}.${key}` : key;
      flattenCsvRows(rows, section, itemIndex, nextPath, nestedValue);
    }
    return;
  }

  rows.push([section, itemIndex === null ? '' : String(itemIndex), fieldPath, String(value)]);
}

function serializeExportDataToCsv(data: ExportedUserData): string {
  const rows: string[][] = [['section', 'item_index', 'field', 'value']];

  for (const [section, value] of Object.entries(data)) {
    if (value === undefined) {
      continue;
    }

    if (Array.isArray(value)) {
      value.forEach((entry, index) => {
        flattenCsvRows(rows, section, index, '', entry);
      });
      continue;
    }

    flattenCsvRows(rows, section, null, '', value);
  }

  return rows.map((row) => row.map(escapeCsvCell).join(',')).join('\n');
}

function representationForExportFormat(format: ExportArtifactFormat): ObjectRepresentation {
  return format === 'csv' ? 'csv_projection' : 'canonical_json';
}

function exportFormatForRepresentation(
  representation: ObjectRepresentation
): ExportArtifactFormat | null {
  if (representation === 'csv_projection') {
    return 'csv';
  }
  if (representation === 'canonical_json') {
    return 'json';
  }
  return null;
}

function normalizeRequestedExportFormat(value: string | undefined, fallback: ExportArtifactFormat) {
  if (value === 'csv' || value === 'json') {
    return value;
  }
  return fallback;
}

async function loadEncryptedExportArtifactRepresentation(
  adapter: DatabaseAdapter,
  env: Env,
  tenantId: string,
  objectCatalogId: string,
  representation: ObjectRepresentation = 'canonical_json'
): Promise<{ content: string; contentType: string } | null> {
  if (!env.EXPORT_ARTIFACTS || !env.OBJECT_ENCRYPTION_ROOT_KEY) {
    return null;
  }

  const artifact = await loadCatalogObjectRepresentation(adapter, env, {
    tenantId,
    objectCatalogId,
    representation,
    expectedClass: 'user_export',
    expectedBucketBinding: 'EXPORT_ARTIFACTS',
    allowPlaintextFallback: false,
  });
  if (!artifact) {
    return null;
  }

  return {
    content: artifact.content,
    contentType: artifact.contentType,
  };
}

async function loadEncryptedExportArtifactChunk(
  adapter: DatabaseAdapter,
  env: Env,
  tenantId: string,
  objectCatalogId: string,
  representation: ObjectRepresentation,
  objectIndex: number
): Promise<{ content: string; contentType: string } | null> {
  if (!env.EXPORT_ARTIFACTS || !env.OBJECT_ENCRYPTION_ROOT_KEY) {
    return null;
  }

  const artifact = await loadCatalogObjectArtifact(adapter, env, {
    tenantId,
    objectCatalogId,
    representation,
    objectIndex,
    expectedClass: 'user_export',
    expectedBucketBinding: 'EXPORT_ARTIFACTS',
    allowPlaintextFallback: false,
  });
  if (!artifact) {
    return null;
  }

  return {
    content: artifact.content,
    contentType: artifact.contentType,
  };
}

function buildExportArtifactManifestResponse(
  request: {
    requestId: string;
    status: string;
    format: ExportArtifactFormat;
    expiresAt?: number | null;
  },
  catalog: ObjectCatalogListResult
): ExportArtifactManifestResponse {
  const objects = catalog.physical.map<ExportArtifactManifestObject>(
    (physical: ObjectCatalogPhysicalRecord) => {
      const format = exportFormatForRepresentation(physical.representation);
      const manifestObject: ExportArtifactManifestObject = {
        format,
        representation: physical.representation,
        objectKind: physical.objectKind,
        objectIndex: physical.chunkIndex ?? 0,
        totalBytes: physical.totalBytes,
        checksumSha256: physical.checksumSha256,
      };

      if (physical.objectKind === 'chunk') {
        manifestObject.chunkUrl =
          `/api/user/data-export/artifacts/${catalog.logical.publicArtifactId}` +
          `/chunks/${physical.chunkIndex ?? 0}${format ? `?format=${format}` : ''}`;
      } else if (format) {
        manifestObject.downloadUrl = `/api/user/data-export/artifacts/${catalog.logical.publicArtifactId}/download?format=${format}`;
      }

      return manifestObject;
    }
  );

  const availableFormats: ExportArtifactFormat[] = Array.from(
    new Set(
      objects
        .map((object: ExportArtifactManifestObject) => object.format)
        .filter(
          (format: ExportArtifactFormat | null): format is ExportArtifactFormat =>
            format === 'json' || format === 'csv'
        )
    )
  );

  return {
    artifactId: catalog.logical.publicArtifactId,
    requestId: request.requestId,
    status: request.status,
    defaultFormat: request.format,
    availableFormats,
    objectClass: catalog.logical.objectClass,
    expiresAt: request.expiresAt,
    createdAt: catalog.logical.createdAt,
    objects,
  };
}

/**
 * Get user ID from request context
 * Supports both access token (Bearer) and session-based (Cookie) auth
 */
async function getUserIdFromContext(c: Context<{ Bindings: Env }>): Promise<string | null> {
  // 1. Try Bearer token authentication first
  const authHeader = c.req.header('Authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const introspection = await introspectTokenFromContext(c);
    const scope = typeof introspection.claims?.scope === 'string' ? introspection.claims.scope : '';
    const scopes = scope.split(/\s+/).filter((value) => value.length > 0);
    if (
      introspection.valid &&
      introspection.claims?.sub &&
      (scopes.includes('data_export') || scopes.includes('authrim:data_export'))
    ) {
      // Not a token that names the user by a sealed reference or by an app's pairwise sub: an
      // export names the user by their id, which such an app must not be given (a client that
      // cannot be read is not trusted either).
      return resolveIntrospectedAccountUserId(
        introspection,
        await introspectedTokenClient(c, introspection)
      );
    }
    return null;
  }

  // 2. Session cookie. The same validation as the other self-service APIs (/api/account/*): the
  //    `authrim_session` cookie, a live session of this tenant, and the user's account data route.
  //    The legacy `sid` cookie is not accepted: current logins never issue it and it was read
  //    without the tenant and liveness checks.
  const accountSession = await requireAccountSession(c);
  if (accountSession instanceof Response) {
    if (accountSession.status >= 500) {
      throw new Error('account_session_validation_failed');
    }
    return null;
  }
  return accountSession.userId;
}

function resolveDataExportJobAdapter(env: Env, fallbackCore: DatabaseAdapter): DatabaseAdapter {
  return env.DB_ADMIN
    ? ensureDatabaseAdapter(env.DB_ADMIN, 'management-data-export-jobs')
    : fallbackCore;
}

interface AdminJobDataExportRow {
  id: string;
  tenant_id: string;
  status: string;
  config: string | null;
  result: string | null;
  created_by: string;
  created_at: number;
  started_at: number | null;
  completed_at: number | null;
  expires_at: number | null;
  result_object_key: string | null;
  error_message: string | null;
  object_catalog_id: string | null;
  public_artifact_id?: string | null;
}

function parseDataExportJobConfig(
  configJson: string | null,
  fallbackUserId?: string
): {
  userId: string;
  format: DataExportFormat;
  includeSections: DataExportSection[];
} {
  let parsed: Record<string, unknown> = {};
  if (configJson) {
    try {
      const value: unknown = JSON.parse(configJson);
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        parsed = value as Record<string, unknown>;
      }
    } catch {
      // Ignore malformed JSON
    }
  }
  const userId = typeof parsed.user_id === 'string' ? parsed.user_id : (fallbackUserId ?? '');
  const format: DataExportFormat = parsed.format === 'csv' ? 'csv' : 'json';
  const includeSections = Array.isArray(parsed.include_sections)
    ? (parsed.include_sections as DataExportSection[])
    : [];
  return { userId, format, includeSections };
}

function parseDataExportJobFileSize(resultJson: string | null): number | null {
  if (!resultJson) return null;
  try {
    const parsed: unknown = JSON.parse(resultJson);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const fileSize = (parsed as Record<string, unknown>).file_size;
      if (typeof fileSize === 'number') return fileSize;
    }
  } catch {
    // Ignore malformed JSON
  }
  return null;
}

/**
 * Request data export
 * POST /api/user/data-export
 *
 * Body:
 * - sections: string[] - Sections to include (optional, defaults to all)
 * - format: 'json' | 'csv' - Export format (optional, defaults to 'json')
 */
export async function dataExportRequestHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = await getUserIdFromContext(c);
    if (!userId) {
      return c.json(
        {
          error: 'unauthorized',
          error_description: 'Authentication required',
        },
        401
      );
    }

    // Parse request body
    let sections: DataExportSection[] = ALL_SECTIONS;
    let format: DataExportFormat = 'json';

    const contentType = c.req.header('Content-Type') || '';
    if (contentType.includes('application/json')) {
      try {
        const body = await c.req.json<{
          sections?: DataExportSection[];
          format?: DataExportFormat;
        }>();
        if (body.sections && Array.isArray(body.sections)) {
          // Validate sections
          const validSections = body.sections.filter((s) => ALL_SECTIONS.includes(s));
          if (validSections.length > 0) {
            sections = validSections;
          }
        }
        if (body.format === 'json' || body.format === 'csv') {
          format = body.format;
        }
      } catch {
        // Ignore parse errors, use defaults
      }
    }

    const tenantId = getTenantIdFromContext(c);
    const authCtx = await resolveExportAccountCore(c, tenantId, userId);

    // Check if data export is enabled
    const exportEnabled = await getConsentDataExportEnabled(c.env);

    if (!exportEnabled) {
      return c.json(
        {
          error: 'feature_disabled',
          error_description: 'Data export is not enabled',
        },
        403
      );
    }

    // Get sync threshold from config
    const syncThresholdKB = await getConsentDataExportSyncThresholdKB(c.env);

    // Estimate data size (simplified - just count records)
    const piiCtx = createPIIContextFromHono(c, tenantId);
    const estimatedSize = await estimateExportSize(
      authCtx.coreAdapter,
      tenantId,
      userId,
      sections,
      piiCtx?.defaultPiiAdapter ?? null
    );

    const now = Date.now();
    const requestId = crypto.randomUUID();

    if (estimatedSize < syncThresholdKB * 1024) {
      // Synchronous export for small data
      const exportedData = await collectExportData(
        c.env,
        authCtx.coreAdapter,
        piiCtx?.defaultPiiAdapter ?? null,
        userId,
        tenantId,
        sections
      );

      // Return JSON directly
      return c.json({
        status: 'completed',
        requestId,
        format,
        data: exportedData,
        exportedAt: now,
      });
    } else {
      // Asynchronous export for large data - create export request in admin_jobs
      const jobAdapter = resolveDataExportJobAdapter(c.env, authCtx.coreAdapter);
      await jobAdapter.execute(
        `INSERT INTO admin_jobs
         (id, tenant_id, job_type, status, config, created_by, created_at, updated_at)
         VALUES (?, ?, 'data_export', 'pending', ?, ?, ?, ?)`,
        [
          requestId,
          tenantId,
          JSON.stringify({
            user_id: userId,
            format,
            include_sections: sections,
          }),
          userId,
          now,
          now,
        ]
      );

      // Queue the export job (if queue is available)
      // For now, return pending status - actual processing would be done by scheduled worker
      return c.json(
        {
          status: 'pending',
          requestId,
          message: 'Export request created. Use GET /api/user/data-export/:id to check status.',
          estimatedWaitSeconds: Math.ceil(estimatedSize / (50 * 1024)), // Rough estimate
        },
        202
      );
    }
  } catch (error) {
    const log = getLogger(c).module('DATA-EXPORT');
    log.error('Failed to create export request', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to create export request',
      },
      500
    );
  }
}

/**
 * Check export status
 * GET /api/user/data-export/:id
 */
export async function dataExportStatusHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = await getUserIdFromContext(c);
    if (!userId) {
      return c.json(
        {
          error: 'unauthorized',
          error_description: 'Authentication required',
        },
        401
      );
    }

    const requestId = c.req.param('id')!;
    if (!requestId) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Request ID is required',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);
    const authCtx = await resolveExportAccountCore(c, tenantId, userId);
    const jobAdapter = resolveDataExportJobAdapter(c.env, authCtx.coreAdapter);

    const result = await jobAdapter.query<AdminJobDataExportRow>(
      `SELECT aj.id, aj.tenant_id, aj.status, aj.config, aj.result, aj.created_by,
              aj.created_at, aj.started_at, aj.completed_at, aj.expires_at,
              aj.result_object_key, aj.error_message,
              aj.object_catalog_id, oc.public_artifact_id
       FROM admin_jobs aj
       LEFT JOIN object_catalog oc
         ON oc.id = aj.object_catalog_id
        AND oc.tenant_id = aj.tenant_id
        AND oc.deleted_at IS NULL
       WHERE aj.id = ? AND aj.created_by = ? AND aj.tenant_id = ? AND aj.job_type = 'data_export'`,
      [requestId, userId, tenantId]
    );

    if (result.length === 0) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Export request not found',
        },
        404
      );
    }

    const request = result[0];
    const parsedConfig = parseDataExportJobConfig(request.config, request.created_by);
    const fileSize = parseDataExportJobFileSize(request.result);

    const response: DataExportRequest = {
      id: request.id,
      publicArtifactId: request.public_artifact_id ?? undefined,
      userId,
      status: request.status as DataExportRequest['status'],
      format: parsedConfig.format,
      includeSections: parsedConfig.includeSections,
      requestedAt: request.created_at,
      startedAt: request.started_at ?? undefined,
      completedAt: request.completed_at ?? undefined,
      expiresAt: request.expires_at ?? undefined,
      fileSize: fileSize ?? undefined,
      availableFormats: request.object_catalog_id ? [parsedConfig.format] : undefined,
      errorMessage: request.error_message ?? undefined,
    };

    return c.json(response);
  } catch (error) {
    const log = getLogger(c).module('DATA-EXPORT');
    log.error('Failed to check export status', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to check export status',
      },
      500
    );
  }
}

interface DataExportDownloadRow {
  id: string;
  status: string;
  format: DataExportFormat;
  include_sections: string;
  expires_at: number | null;
  file_path: string | null;
  object_catalog_id: string | null;
  public_artifact_id: string | null;
}

function toDataExportDownloadRow(row: AdminJobDataExportRow): DataExportDownloadRow {
  const parsed = parseDataExportJobConfig(row.config, row.created_by);
  return {
    id: row.id,
    status: row.status,
    format: parsed.format,
    include_sections: JSON.stringify(parsed.includeSections),
    expires_at: row.expires_at,
    file_path: row.result_object_key,
    object_catalog_id: row.object_catalog_id,
    public_artifact_id: row.public_artifact_id ?? null,
  };
}

async function getDataExportRequestById(
  adapter: DatabaseAdapter,
  requestId: string,
  userId: string,
  tenantId: string
): Promise<DataExportDownloadRow | null> {
  const row = (
    await adapter.query<AdminJobDataExportRow>(
      `SELECT aj.id, aj.tenant_id, aj.status, aj.config, aj.result, aj.created_by,
              aj.created_at, aj.started_at, aj.completed_at, aj.expires_at,
              aj.result_object_key, aj.error_message,
              aj.object_catalog_id, oc.public_artifact_id
         FROM admin_jobs aj
         LEFT JOIN object_catalog oc
           ON oc.id = aj.object_catalog_id
          AND oc.tenant_id = aj.tenant_id
          AND oc.deleted_at IS NULL
        WHERE aj.id = ? AND aj.created_by = ? AND aj.tenant_id = ? AND aj.job_type = 'data_export'`,
      [requestId, userId, tenantId]
    )
  )[0];
  return row ? toDataExportDownloadRow(row) : null;
}

async function getDataExportRequestByArtifactId(
  adapter: DatabaseAdapter,
  artifactId: string,
  userId: string,
  tenantId: string
): Promise<DataExportDownloadRow | null> {
  const row = (
    await adapter.query<AdminJobDataExportRow>(
      `SELECT aj.id, aj.tenant_id, aj.status, aj.config, aj.result, aj.created_by,
              aj.created_at, aj.started_at, aj.completed_at, aj.expires_at,
              aj.result_object_key, aj.error_message,
              aj.object_catalog_id, oc.public_artifact_id
         FROM admin_jobs aj
         INNER JOIN object_catalog oc
           ON oc.id = aj.object_catalog_id
          AND oc.tenant_id = aj.tenant_id
        WHERE oc.public_artifact_id = ?
          AND oc.deleted_at IS NULL
          AND aj.created_by = ?
          AND aj.tenant_id = ?
          AND aj.job_type = 'data_export'`,
      [artifactId, userId, tenantId]
    )
  )[0];
  return row ? toDataExportDownloadRow(row) : null;
}

function createExportFilename(format: DataExportFormat): string {
  return `data-export-${new Date().toISOString().split('T')[0]}.${format}`;
}

async function createMaterializedExportDownloadResponse(
  c: Context<{ Bindings: Env }>,
  adapter: DatabaseAdapter,
  tenantId: string,
  request: DataExportDownloadRow,
  requestedFormat: ExportArtifactFormat
): Promise<Response | null> {
  if (!request.object_catalog_id) {
    return null;
  }

  const artifact = await loadEncryptedExportArtifactRepresentation(
    adapter,
    c.env,
    tenantId,
    request.object_catalog_id,
    representationForExportFormat(requestedFormat)
  );
  if (!artifact) {
    return null;
  }

  return new Response(artifact.content, {
    status: 200,
    headers: {
      'Content-Type':
        artifact.contentType || (requestedFormat === 'csv' ? 'text/csv' : 'application/json'),
      'Content-Disposition': `attachment; filename="${createExportFilename(requestedFormat)}"`,
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'no-store',
    },
  });
}

/**
 * Download exported data
 * GET /api/user/data-export/:id/download
 */
export async function dataExportDownloadHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = await getUserIdFromContext(c);
    if (!userId) {
      return c.json(
        {
          error: 'unauthorized',
          error_description: 'Authentication required',
        },
        401
      );
    }

    const requestId = c.req.param('id')!;
    if (!requestId) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Request ID is required',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);
    const authCtx = await resolveExportAccountCore(c, tenantId, userId);
    const jobAdapter = resolveDataExportJobAdapter(c.env, authCtx.coreAdapter);
    const request = await getDataExportRequestById(jobAdapter, requestId, userId, tenantId);
    if (!request) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Export request not found',
        },
        404
      );
    }

    if (request.status !== 'completed') {
      return c.json(
        {
          error: 'not_ready',
          error_description: `Export is ${request.status}`,
        },
        409
      );
    }

    // Check expiration
    const now = Date.now();
    if (request.expires_at && request.expires_at < now) {
      return c.json(
        {
          error: 'expired',
          error_description: 'Export has expired',
        },
        410
      );
    }

    const manifestView = c.req.header('X-Authrim-Artifact-View') === 'manifest';
    const queryAccessor = c.req as { query?: (key: string) => string | undefined };
    const requestedFormat = normalizeRequestedExportFormat(
      queryAccessor.query?.('format'),
      request.format
    );
    const viewQuery = queryAccessor.query?.('view');
    if (manifestView || viewQuery === 'manifest') {
      if (!request.object_catalog_id || !request.public_artifact_id) {
        return c.json(
          {
            error: 'not_supported',
            error_description: 'Manifest view is only available for materialized exports',
          },
          409
        );
      }

      const catalog = await listObjectCatalogObjects(
        jobAdapter,
        tenantId,
        request.object_catalog_id
      );
      if (!catalog) {
        return c.json(
          {
            error: 'not_found',
            error_description: 'Export artifact manifest not found',
          },
          404
        );
      }

      return c.json(
        buildExportArtifactManifestResponse(
          {
            requestId,
            status: request.status,
            format: request.format,
            expiresAt: request.expires_at,
          },
          catalog
        )
      );
    }

    if (!request.object_catalog_id) {
      return c.json(
        {
          error: 'not_materialized',
          error_description:
            'Completed export does not have a materialized artifact. Retry after background processing or recreate the export request.',
        },
        409
      );
    }

    const materializedResponse = await createMaterializedExportDownloadResponse(
      c,
      jobAdapter,
      tenantId,
      request,
      requestedFormat
    );
    if (materializedResponse) {
      return materializedResponse;
    }

    return c.json(
      {
        error: 'not_found',
        error_description: 'Materialized export artifact not found',
      },
      404
    );
  } catch (error) {
    const log = getLogger(c).module('DATA-EXPORT');
    log.error('Failed to download export', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to download export',
      },
      500
    );
  }
}

export async function dataExportArtifactManifestHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = await getUserIdFromContext(c);
    if (!userId) {
      return c.json(
        {
          error: 'unauthorized',
          error_description: 'Authentication required',
        },
        401
      );
    }

    const artifactId = c.req.param('artifactId')!;
    const tenantId = getTenantIdFromContext(c);
    const authCtx = await resolveExportAccountCore(c, tenantId, userId);
    const jobAdapter = resolveDataExportJobAdapter(c.env, authCtx.coreAdapter);
    const request = await getDataExportRequestByArtifactId(
      jobAdapter,
      artifactId,
      userId,
      tenantId
    );
    if (!request || !request.object_catalog_id || !request.public_artifact_id) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Export artifact not found',
        },
        404
      );
    }

    const catalog = await listObjectCatalogObjects(jobAdapter, tenantId, request.object_catalog_id);
    if (!catalog) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Export artifact manifest not found',
        },
        404
      );
    }

    return c.json(
      buildExportArtifactManifestResponse(
        {
          requestId: request.id,
          status: request.status,
          format: request.format,
          expiresAt: request.expires_at,
        },
        catalog
      )
    );
  } catch (error) {
    const log = getLogger(c).module('DATA-EXPORT');
    log.error('Failed to get export artifact manifest', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to get export artifact manifest',
      },
      500
    );
  }
}

export async function dataExportArtifactDownloadHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = await getUserIdFromContext(c);
    if (!userId) {
      return c.json(
        {
          error: 'unauthorized',
          error_description: 'Authentication required',
        },
        401
      );
    }

    const artifactId = c.req.param('artifactId')!;
    const tenantId = getTenantIdFromContext(c);
    const authCtx = await resolveExportAccountCore(c, tenantId, userId);
    const jobAdapter = resolveDataExportJobAdapter(c.env, authCtx.coreAdapter);
    const request = await getDataExportRequestByArtifactId(
      jobAdapter,
      artifactId,
      userId,
      tenantId
    );
    if (!request) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Export artifact not found',
        },
        404
      );
    }

    if (request.status !== 'completed') {
      return c.json(
        {
          error: 'not_ready',
          error_description: `Export is ${request.status}`,
        },
        409
      );
    }

    if (request.expires_at && request.expires_at < Date.now()) {
      return c.json(
        {
          error: 'expired',
          error_description: 'Export has expired',
        },
        410
      );
    }

    const requestedFormat = normalizeRequestedExportFormat(
      (c.req as { query?: (key: string) => string | undefined }).query?.('format'),
      request.format
    );
    const response = await createMaterializedExportDownloadResponse(
      c,
      jobAdapter,
      tenantId,
      request,
      requestedFormat
    );
    if (!response) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Requested artifact representation is not available',
        },
        404
      );
    }

    return response;
  } catch (error) {
    const log = getLogger(c).module('DATA-EXPORT');
    log.error('Failed to download export artifact', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to download export artifact',
      },
      500
    );
  }
}

export async function dataExportArtifactChunkHandler(c: Context<{ Bindings: Env }>) {
  try {
    const userId = await getUserIdFromContext(c);
    if (!userId) {
      return c.json(
        {
          error: 'unauthorized',
          error_description: 'Authentication required',
        },
        401
      );
    }

    const artifactId = c.req.param('artifactId')!;
    const chunkIndex = Number.parseInt(c.req.param('index') || '0', 10);
    if (!Number.isFinite(chunkIndex) || chunkIndex < 0) {
      return c.json(
        {
          error: 'invalid_request',
          error_description: 'Chunk index must be a non-negative integer',
        },
        400
      );
    }

    const tenantId = getTenantIdFromContext(c);
    const authCtx = await resolveExportAccountCore(c, tenantId, userId);
    const jobAdapter = resolveDataExportJobAdapter(c.env, authCtx.coreAdapter);
    const request = await getDataExportRequestByArtifactId(
      jobAdapter,
      artifactId,
      userId,
      tenantId
    );
    if (!request || !request.object_catalog_id) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Export artifact not found',
        },
        404
      );
    }

    if (request.status !== 'completed') {
      return c.json(
        {
          error: 'not_ready',
          error_description: `Export is ${request.status}`,
        },
        409
      );
    }

    if (request.expires_at && request.expires_at < Date.now()) {
      return c.json(
        {
          error: 'expired',
          error_description: 'Export has expired',
        },
        410
      );
    }

    const requestedFormat = normalizeRequestedExportFormat(
      (c.req as { query?: (key: string) => string | undefined }).query?.('format'),
      request.format
    );
    const chunkArtifact = await loadEncryptedExportArtifactChunk(
      jobAdapter,
      c.env,
      tenantId,
      request.object_catalog_id,
      representationForExportFormat(requestedFormat),
      chunkIndex
    );
    if (!chunkArtifact) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Export artifact chunk not found',
        },
        404
      );
    }

    const chunkMetadata = await loadCatalogObjectRepresentation(authCtx.coreAdapter, c.env, {
      tenantId,
      objectCatalogId: request.object_catalog_id,
      representation: representationForExportFormat(requestedFormat),
      expectedClass: 'user_export',
      expectedBucketBinding: 'EXPORT_ARTIFACTS',
      allowPlaintextFallback: false,
    });
    if (!chunkMetadata) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Export artifact chunk not found',
        },
        404
      );
    }

    const singleObject = chunkMetadata.physical.find(
      (entry: ObjectCatalogPhysicalRecord) => entry.objectKind === 'single'
    );
    if (singleObject) {
      if (chunkIndex !== 0) {
        return c.json(
          {
            error: 'not_found',
            error_description: 'Export artifact chunk not found',
          },
          404
        );
      }

      return new Response(chunkArtifact.content, {
        status: 200,
        headers: {
          'Content-Type':
            chunkArtifact.contentType ||
            (requestedFormat === 'csv' ? 'text/csv' : 'application/json'),
          'Content-Disposition': `attachment; filename="${createExportFilename(requestedFormat)}"`,
          'X-Content-Type-Options': 'nosniff',
          'Cache-Control': 'no-store',
        },
      });
    }

    const chunkRecords = chunkMetadata.physical
      .filter(
        (entry: ObjectCatalogPhysicalRecord) =>
          entry.objectKind === 'chunk' && (entry.chunkIndex ?? -1) >= 0
      )
      .sort(
        (left: ObjectCatalogPhysicalRecord, right: ObjectCatalogPhysicalRecord) =>
          (left.chunkIndex ?? 0) - (right.chunkIndex ?? 0)
      );
    if (chunkIndex >= chunkRecords.length) {
      return c.json(
        {
          error: 'not_found',
          error_description: 'Export artifact chunk not found',
        },
        404
      );
    }

    return new Response(chunkArtifact.content, {
      status: 200,
      headers: {
        'Content-Type':
          chunkArtifact.contentType ||
          (requestedFormat === 'csv' ? 'text/csv' : 'application/json'),
        'Content-Disposition': `attachment; filename="${createExportFilename(requestedFormat)}"`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  } catch (error) {
    const log = getLogger(c).module('DATA-EXPORT');
    log.error('Failed to download export artifact chunk', {}, error as Error);
    return c.json(
      {
        error: 'server_error',
        error_description: 'Failed to download export artifact chunk',
      },
      500
    );
  }
}

export async function processPendingDataExportRequests(
  env: Env,
  logger: {
    info: (message: string, meta?: Record<string, unknown>) => void;
    error: (message: string, meta?: Record<string, unknown>, err?: Error) => void;
  }
): Promise<void> {
  if (!env.EXPORT_ARTIFACTS) {
    logger.info('Skipping data export jobs because EXPORT_ARTIFACTS is not configured');
    return;
  }
  if (!env.OBJECT_ENCRYPTION_ROOT_KEY) {
    logger.info('Skipping data export jobs because OBJECT_ENCRYPTION_ROOT_KEY is not configured');
    return;
  }

  const keyVersion = Number.parseInt(env.OBJECT_ENCRYPTION_KEY_VERSION || '1', 10) || 1;
  const rootKeyHex = env.OBJECT_ENCRYPTION_ROOT_KEY;
  const pendingRequests: Array<{
    request: PendingDataExportRow;
    jobAdapter: DatabaseAdapter;
    bindingRef: string | null;
  }> = [];

  const toPendingRow = (row: AdminJobDataExportRow): PendingDataExportRow => {
    const parsed = parseDataExportJobConfig(row.config, row.created_by);
    return {
      id: row.id,
      tenant_id: row.tenant_id,
      user_id: parsed.userId,
      status: (row.status === 'processing' ? 'processing' : 'pending') as 'pending' | 'processing',
      format: parsed.format,
      include_sections: JSON.stringify(parsed.includeSections),
      requested_at: row.created_at,
    };
  };

  if (env.DB_ADMIN) {
    const adminJobAdapter = ensureDatabaseAdapter(env.DB_ADMIN, 'management-data-export-jobs');
    const rows = await adminJobAdapter.query<AdminJobDataExportRow>(
      `SELECT id, tenant_id, status, config, result, created_by, created_at,
              started_at, completed_at, expires_at, result_object_key,
              error_message, object_catalog_id
         FROM admin_jobs
        WHERE job_type = 'data_export' AND status IN ('pending', 'processing')
        ORDER BY created_at ASC
        LIMIT ?`,
      [DATA_EXPORT_PROCESS_BATCH_LIMIT]
    );
    pendingRequests.push(
      ...rows.map((row) => ({
        request: toPendingRow(row),
        jobAdapter: adminJobAdapter,
        bindingRef: null,
      }))
    );
  } else {
    if (!env.CONTROL || !env.AUTHRIM_CONFIG) {
      throw new Error('data_export_account_directory_unavailable');
    }
    const rawCursor = (await env.AUTHRIM_CONFIG.get(DATA_EXPORT_SHARD_CURSOR_KEY))?.trim() || null;
    if (rawCursor && !/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u.test(rawCursor)) {
      throw new Error('data_export_shard_cursor_invalid');
    }
    let shards = await env.CONTROL.listAccountDirectorySourceShards({
      afterShardId: rawCursor,
      limit: DATA_EXPORT_SHARD_PAGE_LIMIT,
    });
    if (shards.length === 0 && rawCursor) {
      shards = await env.CONTROL.listAccountDirectorySourceShards({
        afterShardId: null,
        limit: DATA_EXPORT_SHARD_PAGE_LIMIT,
      });
    }
    if (shards.length > DATA_EXPORT_SHARD_PAGE_LIMIT) {
      throw new Error('data_export_shard_page_invalid');
    }

    let lastVisitedShardId: string | null = null;
    for (const shard of shards) {
      if (
        typeof shard.shardId !== 'string' ||
        typeof shard.bindingRef !== 'string' ||
        !Number.isSafeInteger(shard.routeGeneration) ||
        shard.routeGeneration < 1
      ) {
        throw new Error('data_export_shard_page_invalid');
      }
      const binding = (env as unknown as Record<string, unknown>)[shard.bindingRef];
      if (!isD1DatabaseLike(binding)) throw new Error('data_export_source_binding_unavailable');
      const sourceCore = ensureDatabaseAdapter(binding, 'management-data-export-source');
      const remaining = DATA_EXPORT_PROCESS_BATCH_LIMIT - pendingRequests.length;
      if (remaining > 0) {
        const rows = await sourceCore.query<AdminJobDataExportRow>(
          `SELECT id, tenant_id, status, config, result, created_by, created_at,
                  started_at, completed_at, expires_at, result_object_key,
                  error_message, object_catalog_id
             FROM admin_jobs
            WHERE job_type = 'data_export' AND status IN ('pending', 'processing')
            ORDER BY created_at ASC
            LIMIT ?`,
          [remaining]
        );
        pendingRequests.push(
          ...rows.map((row) => ({
            request: toPendingRow(row),
            jobAdapter: sourceCore,
            bindingRef: shard.bindingRef,
          }))
        );
      }
      lastVisitedShardId = shard.shardId;
      if (pendingRequests.length >= DATA_EXPORT_PROCESS_BATCH_LIMIT) break;
    }
    await env.AUTHRIM_CONFIG.put(DATA_EXPORT_SHARD_CURSOR_KEY, lastVisitedShardId ?? '');
  }

  for (const work of pendingRequests) {
    const { request, jobAdapter } = work;
    if (request.status === 'pending') {
      const claimNow = Date.now();
      const claimed = await jobAdapter.execute(
        `UPDATE admin_jobs
            SET status = 'processing', started_at = ?, updated_at = ?
          WHERE id = ? AND tenant_id = ? AND job_type = 'data_export' AND status = 'pending'`,
        [claimNow, claimNow, request.id, request.tenant_id]
      );
      if ((claimed.rowsAffected ?? 0) === 0) {
        continue;
      }
    }

    try {
      const accountData = await resolveAccountDataContext(env, {
        tenantId: request.tenant_id,
        accountId: request.user_id,
      });
      if (work.bindingRef && accountData.coreBindingRef !== work.bindingRef) {
        throw new Error('data_export_account_route_conflict');
      }
      const coreAdapter = ensureDatabaseAdapter(
        accountData.coreDb,
        'management-data-export-account'
      );
      const piiAdapter = ensureDatabaseAdapter(accountData.piiDb, 'management-data-export-pii');
      const sections = JSON.parse(request.include_sections) as DataExportSection[];
      const exportedData = await collectExportData(
        env,
        coreAdapter,
        piiAdapter,
        request.user_id,
        request.tenant_id,
        sections
      );

      const content =
        request.format === 'csv'
          ? serializeExportDataToCsv(exportedData)
          : JSON.stringify(exportedData, null, 2);
      const contentType = request.format === 'csv' ? 'text/csv' : 'application/json';
      const filePath = buildDataExportObjectKey(request.tenant_id, request.id, request.format);
      const now = Date.now();
      const expiresAt = now + DATA_EXPORT_DOWNLOAD_TTL_MS;
      const fileSize = new TextEncoder().encode(content).byteLength;

      await jobAdapter.transaction(async (tx) => {
        const { catalogId, primaryObjectKey } = await materializeEncryptedObjectArtifact(
          tx as unknown as DatabaseAdapter,
          env.EXPORT_ARTIFACTS!,
          {
            tenantId: request.tenant_id,
            objectClass: 'user_export',
            representation: representationForExportFormat(request.format),
            objectKeyBase: filePath,
            content,
            contentType,
            rootKeyHex,
            keyVersion,
          }
        );
        await tx.execute(
          `UPDATE admin_jobs
              SET status = 'completed',
                  completed_at = ?,
                  updated_at = ?,
                  expires_at = ?,
                  result_object_key = ?,
                  object_catalog_id = ?,
                  result = ?,
                  error_message = NULL
            WHERE id = ? AND tenant_id = ? AND job_type = 'data_export'`,
          [
            now,
            now,
            expiresAt,
            primaryObjectKey,
            catalogId,
            JSON.stringify({ file_size: fileSize }),
            request.id,
            request.tenant_id,
          ]
        );
      });

      logger.info('Data export request materialized', {
        request_id: request.id,
        tenant_id: request.tenant_id,
        format: request.format,
        file_path: filePath,
      });
    } catch (error) {
      const errorCode =
        error instanceof Error &&
        /^data_export_[a-z0-9_]+$/u.test(error.message) &&
        error.message.length <= 128
          ? error.message
          : 'data_export_processing_failed';
      const failedAt = Date.now();
      await jobAdapter.execute(
        `UPDATE admin_jobs
            SET status = 'failed',
                completed_at = ?,
                updated_at = ?,
                error_message = ?
          WHERE id = ? AND tenant_id = ? AND job_type = 'data_export'`,
        [failedAt, failedAt, errorCode, request.id, request.tenant_id]
      );
      logger.error(
        'Data export request processing failed',
        { request_id: request.id },
        error as Error
      );
    }
  }
}

/**
 * Estimate export data size (simplified)
 */
async function estimateExportSize(
  adapter: { query: <T>(sql: string, params?: unknown[]) => Promise<T[]> },
  tenantId: string,
  userId: string,
  sections: DataExportSection[],
  piiAdapter: { query: <T>(sql: string, params?: unknown[]) => Promise<T[]> } | null = null
): Promise<number> {
  let totalSize = 0;

  // Estimate ~500 bytes per consent record
  if (sections.includes('consents')) {
    const consents = await adapter.query<{ count: number }>(
      "SELECT COUNT(*) as count FROM protocol_release_consents WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ?",
      [tenantId, userId]
    );
    totalSize += (consents[0]?.count || 0) * 500;
  }

  // Session data is read from Durable Objects during export and is not estimated from D1.

  // Estimate ~300 bytes per audit log entry
  if (sections.includes('audit_log')) {
    const logs = await adapter.query<{ count: number }>(
      "SELECT COUNT(*) as count FROM core_audit_events WHERE tenant_id = ? AND event_category = 'consent' AND subject_id = ?",
      [tenantId, userId]
    );
    totalSize += (logs[0]?.count || 0) * 300;
  }

  // Estimate ~400 bytes per passkey
  if (sections.includes('passkeys')) {
    const passkeys = await adapter.query<{ count: number }>(
      'SELECT COUNT(*) as count FROM passkeys WHERE tenant_id = ? AND user_id = ?',
      [tenantId, userId]
    );
    totalSize += (passkeys[0]?.count || 0) * 400;
  }

  // The response records' own size (their answers, ~200 bytes each besides), read from the
  // account's PII database: answers vary too much in size for a count to tell.
  if (sections.includes('screen_responses') && piiAdapter) {
    const responses = await piiAdapter.query<{ count: number; bytes: number | null }>(
      `SELECT COUNT(*) as count, CAST(COALESCE(SUM(LENGTH(answers_json)), 0) AS BIGINT) as bytes
         FROM screen_responses WHERE tenant_id = ? AND user_id = ?`,
      [tenantId, userId]
    );
    totalSize += Number(responses[0]?.bytes || 0) * 2 + Number(responses[0]?.count || 0) * 200;
  }

  // Add base overhead for profile
  if (sections.includes('profile')) {
    totalSize += 2000; // Profile data estimate
  }

  return totalSize;
}

/**
 * Convert Unix timestamp to ISO string
 */
function toISOString(timestamp: number): string {
  return new Date(timestamp).toISOString();
}

/**
 * Collect user data for export
 */
async function collectExportData(
  env: Env,
  coreAdapter: DatabaseAdapter,
  piiAdapter: DatabaseAdapter | null,
  userId: string,
  tenantId: string,
  sections: DataExportSection[]
): Promise<ExportedUserData> {
  const now = Date.now();
  const exportedData: ExportedUserData = {
    metadata: {
      exportedAt: toISOString(now),
      format: 'json',
      version: '1.0',
      userId,
      tenantId,
    },
  };

  // Collect profile data
  if (sections.includes('profile')) {
    if (piiAdapter) {
      const runtimeUser = await new CanonicalRuntimeUserStore({
        coreAdapter,
        piiAdapter,
        tenantId,
      }).findById(userId, { includeInactive: true });
      if (runtimeUser) {
        exportedData.profile = {
          id: runtimeUser.id,
          email: runtimeUser.email ?? '',
          emailVerified: runtimeUser.email_verified === 1,
          phoneNumber: runtimeUser.phone_number ?? undefined,
          phoneNumberVerified: runtimeUser.phone_number_verified === 1,
          name: runtimeUser.name ?? undefined,
          givenName: runtimeUser.given_name ?? undefined,
          familyName: runtimeUser.family_name ?? undefined,
          middleName: runtimeUser.middle_name ?? undefined,
          nickname: runtimeUser.nickname ?? undefined,
          preferredUsername: runtimeUser.preferred_username ?? undefined,
          picture: runtimeUser.picture ?? undefined,
          website: runtimeUser.website ?? undefined,
          gender: runtimeUser.gender ?? undefined,
          birthdate: runtimeUser.birthdate ?? undefined,
          zoneinfo: runtimeUser.zoneinfo ?? undefined,
          locale: runtimeUser.locale ?? undefined,
          createdAt: runtimeUser.created_at,
          updatedAt: runtimeUser.updated_at,
        };
      }
    }
  }

  // Collect consents
  if (sections.includes('consents')) {
    const consents = await coreAdapter.query<{
      client_id: string;
      scope: string;
      selected_scopes: string | null;
      granted_at: number;
      expires_at: number | null;
      privacy_policy_version: string | null;
      tos_version: string | null;
    }>(
      `SELECT target_id AS client_id, COALESCE(scope, '') AS scope, selected_scopes,
              COALESCE(granted_at, created_at) AS granted_at, expires_at,
              privacy_policy_version, tos_version
       FROM protocol_release_consents
       WHERE tenant_id = ? AND protocol = 'oauth2' AND user_id = ? AND status = 'active'`,
      [tenantId, userId]
    );

    exportedData.consents = consents.map((c) => ({
      clientId: c.client_id,
      scopes: c.scope.split(' '),
      selectedScopes: c.selected_scopes ? JSON.parse(c.selected_scopes) : undefined,
      grantedAt: toISOString(c.granted_at),
      expiresAt: c.expires_at ? toISOString(c.expires_at) : undefined,
      policyVersions:
        c.privacy_policy_version || c.tos_version
          ? {
              privacyPolicy: c.privacy_policy_version ?? undefined,
              termsOfService: c.tos_version ?? undefined,
            }
          : undefined,
    }));
  }

  // Information release decisions on SAML SPs (kept with the person, item keys only)
  if (sections.includes('consents')) {
    const decisions = await coreAdapter.query<{
      sp_entity_id: string;
      approved_json: string;
      declined_json: string;
      refused: number | string | boolean;
      mode: string;
      basis: string;
      decided_at: number | string;
    }>(
      `SELECT c.target_id AS sp_entity_id,
              COALESCE(c.approved_json, '[]') AS approved_json,
              COALESCE(c.declined_json, '[]') AS declined_json,
              c.refused,
              COALESCE(c.release_mode, 'once') AS mode,
              COALESCE(c.release_basis, 'consent') AS basis,
              COALESCE(c.decided_at, c.created_at) AS decided_at
         FROM protocol_release_consents c
        WHERE c.tenant_id = ? AND c.protocol = 'saml' AND c.user_id = ?
          AND c.status = 'active'
          AND c.consent_generation = c.revocation_generation
        ORDER BY COALESCE(c.decided_at, c.created_at) DESC`,
      [tenantId, userId]
    );
    exportedData.samlReleaseConsents = decisions.map((row) => ({
      spEntityId: row.sp_entity_id,
      approved: parseExportNames(row.approved_json),
      declined: parseExportNames(row.declined_json),
      refused: row.refused === true || Number(row.refused) === 1,
      mode: row.mode,
      basis: row.basis,
      decidedAt: toISOString(Number(row.decided_at)),
    }));
  }

  // Collect active sessions (without sensitive data)
  if (sections.includes('sessions')) {
    const indexed = await getSessionRevocationStore(env, tenantId, userId).listActiveSessionsRpc(
      tenantId,
      userId,
      `account:${userId}`,
      now
    );
    const sessions: Session[] = [];
    for (const entry of indexed.slice(0, 100)) {
      if (!isShardedSessionId(entry.sessionId)) continue;
      const { stub } = getSessionStoreBySessionId(env, entry.sessionId, tenantId);
      const session = (await stub.getSessionRpc(entry.sessionId)) as Session | null;
      if (session?.tenantId === tenantId && session.userId === userId) sessions.push(session);
    }
    exportedData.sessions = sessions.map((session) => ({
      id: session.id,
      createdAt: toISOString(session.createdAt),
      expiresAt: toISOString(session.expiresAt),
    }));
  }

  // Collect consent history (audit log), page by page: the whole history, not only its latest
  // entries, with the information release decided at each step (item names, never values).
  if (sections.includes('audit_log')) {
    const history: Array<{
      id: string;
      client_id: string;
      action: string;
      scopes_before: string | null;
      scopes_after: string | null;
      created_at: number;
      metadata_json: string | null;
    }> = [];
    let cursor: { createdAt: number; id: string } | null = null;
    for (let page = 0; page < CONSENT_HISTORY_EXPORT_MAX_PAGES; page++) {
      const rows: typeof history = await coreAdapter.query(
        `SELECT id, client_id, action, scopes_before, scopes_after, created_at, metadata_json
           FROM consent_history
          WHERE tenant_id = ? AND user_id = ?
            ${cursor ? 'AND (created_at < ? OR (created_at = ? AND id < ?))' : ''}
          ORDER BY created_at DESC, id DESC
          LIMIT ${CONSENT_HISTORY_EXPORT_PAGE_SIZE}`,
        cursor
          ? [tenantId, userId, cursor.createdAt, cursor.createdAt, cursor.id]
          : [tenantId, userId]
      );
      history.push(...rows);
      if (rows.length < CONSENT_HISTORY_EXPORT_PAGE_SIZE) break;
      const last = rows[rows.length - 1];
      cursor = { createdAt: Number(last.created_at), id: last.id };
    }

    exportedData.consentHistory = history.map((h) => {
      const metadata = parseExportRecord(h.metadata_json);
      return {
        action: h.action,
        clientId: h.client_id,
        scopesBefore: h.scopes_before ? JSON.parse(h.scopes_before) : undefined,
        scopesAfter: h.scopes_after ? JSON.parse(h.scopes_after) : undefined,
        ...(metadata && typeof metadata.release === 'object' && metadata.release
          ? { release: metadata.release as Record<string, unknown> }
          : {}),
        ...(metadata && typeof metadata.protocol === 'string'
          ? { protocol: metadata.protocol }
          : {}),
        timestamp: toISOString(Number(h.created_at)),
      };
    });
  }

  // Collect passkeys (minimal info for portability)
  if (sections.includes('passkeys')) {
    const passkeys = await coreAdapter.query<{
      id: string;
      created_at: number;
      last_used_at: number | null;
      name: string | null;
    }>(
      `SELECT id, created_at, last_used_at, name
       FROM user_passkeys
       WHERE tenant_id = ? AND user_id = ?`,
      [tenantId, userId]
    );

    exportedData.passkeys = passkeys.map((p) => ({
      id: p.id,
      deviceName: p.name ?? undefined,
      createdAt: toISOString(p.created_at),
      lastUsedAt: p.last_used_at ? toISOString(p.last_used_at) : undefined,
    }));
  }

  // Collect the response records (the account's PII database)
  if (sections.includes('screen_responses') && piiAdapter) {
    const responses = await piiAdapter.query<{
      id: string;
      screen_id: string;
      screen_key: string;
      flow_id: string;
      answers_json: string;
      created_at: number | string;
      updated_at: number | string;
    }>(
      `SELECT id, screen_id, screen_key, flow_id, answers_json, created_at, updated_at
       FROM screen_responses
       WHERE tenant_id = ? AND user_id = ?
       ORDER BY created_at ASC, id ASC`,
      [tenantId, userId]
    );
    exportedData.screenResponses = responses.map((row) => ({
      id: row.id,
      screenId: row.screen_id,
      screenKey: row.screen_key,
      flowId: row.flow_id,
      answers: parseExportAnswers(row.answers_json),
      createdAt: toISOString(Number(row.created_at)),
      updatedAt: toISOString(Number(row.updated_at)),
    }));
  }

  return exportedData;
}

/** A response record's answers; a value that does not read as an object is exported as none. */
function parseExportAnswers(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}
