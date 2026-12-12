/**
 * Compliance report endpoints:
 * - GET  /api/admin/compliance/reports               reports, newest first (cursor pagination)
 * - POST /api/admin/compliance/reports               generate one (compliance/reports.ts)
 * - GET  /api/admin/compliance/reports/:id           one report
 * - GET  /api/admin/compliance/reports/:id/download  its file, while it has not expired
 *
 * Generating and downloading are audited. The file is kept encrypted in EXPORT_ARTIFACTS,
 * catalogued in the admin database, and its SHA-256 recorded and checked on download.
 */
import type { Context } from 'hono';
import { LogQueryIncompleteError, logQueryErrorResponse } from '../log-archive-query';
import { logCoverageHeaders, type LogReadCoverage } from '../log-read-adapter';
import { legacyDatetimeString, z } from '../zod';
import {
  AR_ERROR_CODES,
  createAuthContextFromHono,
  createErrorResponse,
  getLogger,
  getTenantIdFromContext,
  getTenantMetadataContextFromHono,
  loadCatalogObjectRepresentation,
  requireAdminDatabaseAdapter,
  resolveTenantAuditProfileFromEnv,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { readComplianceStatus } from '../admin-compliance';
import { materializeEncryptedObjectArtifact } from '../object-artifact-materialization';
import { usesRoutedAccountStorage } from '../tenant-routed-storage';
import {
  removeReportFile,
  accessReviewReport,
  auditLogReport,
  complianceStatusReport,
  COMPLIANCE_REPORT_TYPES,
  MAX_AUDIT_REPORT_DAYS,
  mfaCoverageReport,
  REPORT_EXPIRY_DAYS,
  ReportTooLargeError,
  ReportUnavailableError,
  type ComplianceReportType,
  type GeneratedReport,
} from './reports';
import { recordAdminOperationAudit } from '../admin-operation-audit';

const DAY_MS = 24 * 60 * 60 * 1000;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

/**
 * generating: stored, its generation not audited yet (not downloadable); failed: error says why;
 * expired: its download period ended and its file is deleted.
 */
const REPORT_STATUSES = ['generating', 'completed', 'failed', 'expired'] as const;

interface ComplianceReportRow {
  id: string;
  type: string;
  name: string;
  status: string;
  requested_by: string | null;
  parameters: string | null;
  error_message: string | null;
  created_at: string;
  created_at_ms: number;
  completed_at: string | null;
  expires_at: string | null;
  object_catalog_id: string | null;
  object_key_base: string | null;
  artifact_sha256: string | null;
  format: string | null;
  row_count: number | null;
  size_bytes: number | null;
}

interface AdminJobComplianceRow {
  id: string;
  status: string;
  current_step: string | null;
  config: string | null;
  result: string | null;
  error_message: string | null;
  created_by: string;
  created_at: number;
  completed_at: number | null;
  expires_at: number | null;
  object_catalog_id: string | null;
  result_object_key: string | null;
}

const REPORT_JOB_TYPE = 'compliance_report';
const REPORT_JOB_COLUMNS = `id, status, current_step, config, result, error_message, created_by,
  created_at, completed_at, expires_at, object_catalog_id, result_object_key`;

function parseJsonObject(value: string | null): Record<string, unknown> {
  if (!value) return {};
  try {
    const parsed: unknown = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function fromAdminJobRow(row: AdminJobComplianceRow): ComplianceReportRow {
  const config = parseJsonObject(row.config);
  const result = parseJsonObject(row.result);
  const createdAtMs = Number(row.created_at);
  const completedAtMs = row.completed_at !== null ? Number(row.completed_at) : null;
  const expiresAtMs = row.expires_at !== null ? Number(row.expires_at) : null;
  const rawParams = config.parameters;
  const parameters =
    typeof rawParams === 'string'
      ? rawParams
      : rawParams && typeof rawParams === 'object' && !Array.isArray(rawParams)
        ? JSON.stringify(rawParams)
        : null;
  const requestedBy =
    'requested_by' in config
      ? typeof config.requested_by === 'string'
        ? config.requested_by
        : null
      : row.created_by === 'system'
        ? null
        : row.created_by;
  return {
    id: row.id,
    type: typeof config.type === 'string' ? config.type : (row.current_step ?? 'compliance_status'),
    name: typeof config.name === 'string' ? config.name : row.id,
    status: row.status,
    requested_by: requestedBy,
    parameters,
    error_message: row.error_message,
    created_at: new Date(createdAtMs).toISOString(),
    created_at_ms: createdAtMs,
    completed_at: completedAtMs !== null ? new Date(completedAtMs).toISOString() : null,
    expires_at: expiresAtMs !== null ? new Date(expiresAtMs).toISOString() : null,
    object_catalog_id: row.object_catalog_id,
    object_key_base: row.result_object_key,
    artifact_sha256: typeof result.artifact_sha256 === 'string' ? result.artifact_sha256 : null,
    format: typeof result.format === 'string' ? result.format : null,
    row_count: typeof result.row_count === 'number' ? result.row_count : null,
    size_bytes: typeof result.size_bytes === 'number' ? result.size_bytes : null,
  };
}

const CreateSchema = z
  .object({
    type: z.enum(COMPLIANCE_REPORT_TYPES),
    name: z.string().trim().min(1).max(200).optional(),
    parameters: z
      .object({
        review_id: z.string().trim().min(1).max(128).optional(),
        from: legacyDatetimeString({ offset: true }).optional(),
        to: legacyDatetimeString({ offset: true }).optional(),
      })
      .strict()
      .optional(),
  })
  .strict()
  .superRefine((value, context) => {
    const parameters = value.parameters ?? {};
    if (value.type === 'access_review' && !parameters.review_id) {
      context.addIssue({
        code: 'custom',
        path: ['parameters', 'review_id'],
        message: 'Required for an access review report',
      });
    }
    if (value.type === 'audit_log') {
      const from = Date.parse(parameters.from ?? '');
      const to = Date.parse(parameters.to ?? '');
      if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) {
        context.addIssue({
          code: 'custom',
          path: ['parameters'],
          message: 'from and to (after from) are required for an audit log report',
        });
      } else if (to - from > MAX_AUDIT_REPORT_DAYS * DAY_MS) {
        context.addIssue({
          code: 'custom',
          path: ['parameters'],
          message: `An audit log report covers at most ${MAX_AUDIT_REPORT_DAYS} days`,
        });
      }
    }
  });

function coreAdapter(c: Context<{ Bindings: Env }>, tenantId: string): DatabaseAdapter {
  return createAuthContextFromHono(c, tenantId).coreAdapter;
}

function reportsAdapter(c: Context<{ Bindings: Env }>, tenantId: string): DatabaseAdapter {
  if (c.env.DB_ADMIN) {
    return requireAdminDatabaseAdapter(c.env, 'compliance-reports');
  }
  return coreAdapter(c, tenantId);
}

function adminId(c: Context<{ Bindings: Env }>): string | null {
  const admin = (c as unknown as { get(key: string): unknown }).get('adminAuth') as
    | { userId?: string }
    | undefined;
  return admin?.userId ?? null;
}

async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function parseParameters(value: string | null): Record<string, unknown> | null {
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

function storedLogCoverage(row: ComplianceReportRow): LogReadCoverage | undefined {
  const raw = parseParameters(row.parameters)?.log_coverage;
  if (raw === undefined) return;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new LogQueryIncompleteError();
  const value = raw as Record<string, unknown>;
  if (
    !['snapshot', 'eventual'].includes(String(value.consistency)) ||
    typeof value.pending_deliveries !== 'number' ||
    !Number.isSafeInteger(value.pending_deliveries) ||
    value.pending_deliveries < 0 ||
    typeof value.complete !== 'boolean' ||
    (value.consistency === 'eventual' && value.complete)
  )
    throw new LogQueryIncompleteError();
  return {
    consistency: value.consistency as 'snapshot' | 'eventual',
    pending_deliveries: value.pending_deliveries,
    complete: value.complete,
  };
}
function applyReportLogCoverage(c: Context<{ Bindings: Env }>, row: ComplianceReportRow): void {
  const coverage = storedLogCoverage(row);
  if (coverage) logCoverageHeaders(c)(coverage);
}

/** A report as the API shows it (its storage reference stays internal). */
function serializeReport(row: ComplianceReportRow, now = Date.now()) {
  const expired =
    row.status === 'expired' ||
    (row.status === 'completed' && row.expires_at !== null && Date.parse(row.expires_at) <= now);
  return {
    report_id: row.id,
    type: row.type,
    name: row.name,
    status: expired ? 'expired' : row.status,
    requested_by: row.requested_by,
    parameters: parseParameters(row.parameters),
    format: row.format,
    row_count: row.row_count,
    size_bytes: row.size_bytes,
    sha256: row.artifact_sha256,
    error: row.error_message,
    created_at: row.created_at,
    completed_at: row.completed_at,
    expires_at: row.expires_at,
    downloadable: row.status === 'completed' && !expired && row.object_catalog_id !== null,
  };
}

function reportNotFound(c: Context<{ Bindings: Env }>, id: string) {
  return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
    variables: { resource: 'compliance_report', id },
  });
}

function encodeCursor(row: ComplianceReportRow): string {
  return Buffer.from(JSON.stringify({ id: row.id, created_at: row.created_at_ms })).toString(
    'base64url'
  );
}

function decodeCursor(cursor: string): { id: string; created_at: number } | null {
  try {
    const parsed = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
      id?: unknown;
      created_at?: unknown;
    };
    if (typeof parsed.id !== 'string') return null;
    if (typeof parsed.created_at === 'number' && Number.isFinite(parsed.created_at)) {
      return { id: parsed.id, created_at: parsed.created_at };
    }
    if (typeof parsed.created_at === 'string') {
      const parsedMs = Date.parse(parsed.created_at);
      if (Number.isFinite(parsedMs)) {
        return { id: parsed.id, created_at: parsedMs };
      }
    }
    return null;
  } catch {
    return null;
  }
}

/** GET /api/admin/compliance/reports */
export async function listComplianceReports(c: Context<{ Bindings: Env }>) {
  const tenantId = getTenantIdFromContext(c);
  const now = Date.now();
  const limit = Math.min(
    Math.max(Number.parseInt(c.req.query('limit') || '', 10) || DEFAULT_LIMIT, 1),
    MAX_LIMIT
  );
  const where = ['tenant_id = ?', 'job_type = ?'];
  const params: unknown[] = [tenantId, REPORT_JOB_TYPE];
  const cursor = c.req.query('cursor');
  if (cursor) {
    const position = decodeCursor(cursor);
    if (!position) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'cursor', reason: 'Invalid cursor' },
      });
    }
    where.push('(created_at < ? OR (created_at = ? AND id > ?))');
    params.push(position.created_at, position.created_at, position.id);
  }
  const status = c.req.query('status');
  if (status) {
    if (!(REPORT_STATUSES as readonly string[]).includes(status)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'status', reason: `One of ${REPORT_STATUSES.join(', ')}` },
      });
    }
    // As each report is shown: a completed one past its download period is expired, though
    // the retention task may not have marked it yet.
    if (status === 'expired') {
      where.push(
        "(status = 'expired' OR (status = 'completed' AND expires_at IS NOT NULL AND expires_at <= ?))"
      );
      params.push(now);
    } else if (status === 'completed') {
      where.push("status = 'completed' AND (expires_at IS NULL OR expires_at > ?)");
      params.push(now);
    } else {
      where.push('status = ?');
      params.push(status);
    }
  }
  const type = c.req.query('type');
  if (type) {
    if (!(COMPLIANCE_REPORT_TYPES as readonly string[]).includes(type)) {
      return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
        variables: { field: 'type', reason: `One of ${COMPLIANCE_REPORT_TYPES.join(', ')}` },
      });
    }
    where.push('current_step = ?');
    params.push(type);
  }
  try {
    const rawRows = await reportsAdapter(c, tenantId).query<AdminJobComplianceRow>(
      `SELECT ${REPORT_JOB_COLUMNS} FROM admin_jobs
        WHERE ${where.join(' AND ')}
        ORDER BY created_at DESC, id ASC
        LIMIT ?`,
      [...params, limit + 1]
    );
    const rows = rawRows.map(fromAdminJobRow);
    const page = rows.slice(0, limit);
    return c.json({
      data: page.map((row) => serializeReport(row, now)),
      pagination: {
        has_more: rows.length > limit,
        ...(rows.length > limit ? { next_cursor: encodeCursor(page[page.length - 1]) } : {}),
      },
    });
  } catch (error) {
    getLogger(c)
      .module('COMPLIANCE-REPORTS')
      .error('Failed to list compliance reports', {}, error as Error);
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
}

/** GET /api/admin/compliance/reports/:id */
export async function getComplianceReport(c: Context<{ Bindings: Env }>) {
  const tenantId = getTenantIdFromContext(c);
  const id = c.req.param('id')!;
  const rawRow = await reportsAdapter(c, tenantId).queryOne<AdminJobComplianceRow>(
    `SELECT ${REPORT_JOB_COLUMNS} FROM admin_jobs WHERE tenant_id = ? AND id = ? AND job_type = ?`,
    [tenantId, id, REPORT_JOB_TYPE]
  );
  const row = rawRow ? fromAdminJobRow(rawRow) : null;
  if (!row) return reportNotFound(c, id);
  try {
    applyReportLogCoverage(c, row);
  } catch (error) {
    return logQueryErrorResponse(c, error) ?? createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
  return c.json(serializeReport(row));
}

/** Makes the report's content; an error that is the request's fault becomes a response. */
async function generate(
  c: Context<{ Bindings: Env }>,
  tenantId: string,
  input: z.infer<typeof CreateSchema>,
  adminAdapter: DatabaseAdapter
): Promise<GeneratedReport> {
  const type: ComplianceReportType = input.type;
  if (type === 'access_review') {
    return accessReviewReport(coreAdapter(c, tenantId), tenantId, input.parameters!.review_id!);
  }
  if (type === 'mfa_coverage') {
    return mfaCoverageReport(c.env, adminAdapter, tenantId, {
      routed: usesRoutedAccountStorage(getTenantMetadataContextFromHono(c)),
    });
  }
  if (type === 'audit_log') {
    const auditProfile = await resolveTenantAuditProfileFromEnv(c.env, tenantId, {
      strict: true,
    });
    return auditLogReport(c.env, auditProfile, tenantId, {
      fromMs: Date.parse(input.parameters!.from!),
      toMs: Date.parse(input.parameters!.to!),
    });
  }
  return complianceStatusReport(await readComplianceStatus(c));
}

/** POST /api/admin/compliance/reports */
export async function createComplianceReport(c: Context<{ Bindings: Env }>) {
  const tenantId = getTenantIdFromContext(c);
  const log = getLogger(c).module('COMPLIANCE-REPORTS');
  const parsed = CreateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return createErrorResponse(c, AR_ERROR_CODES.VALIDATION_INVALID_VALUE, {
      variables: {
        field: 'body',
        reason: parsed.error.issues.map((issue) => issue.message).join(', '),
      },
    });
  }
  const input = parsed.data;
  if (!c.env.DB_ADMIN || !c.env.EXPORT_ARTIFACTS || !c.env.OBJECT_ENCRYPTION_ROOT_KEY) {
    return c.json(
      {
        error: 'report_storage_unavailable',
        error_description:
          'Report storage (admin database, artifact bucket, encryption key) is not configured',
      },
      503
    );
  }
  const adminAdapter = requireAdminDatabaseAdapter(c.env, 'compliance-reports');
  const id = crypto.randomUUID();
  const now = Date.now();
  const createdAtIso = new Date(now).toISOString();
  const name = input.name ?? `${input.type} ${createdAtIso.slice(0, 10)}`;
  let parametersObj: Record<string, unknown> | null = input.parameters
    ? { ...input.parameters }
    : null;
  const requestedBy = adminId(c);
  const record = (status: 'generating' | 'failed', fields: Record<string, unknown>) => {
    const configJson = JSON.stringify({
      type: input.type,
      name,
      requested_by: requestedBy,
      parameters: parametersObj,
    });
    const resultJson =
      fields.format !== undefined ||
      fields.row_count !== undefined ||
      fields.size_bytes !== undefined ||
      fields.sha256 !== undefined
        ? JSON.stringify({
            format: fields.format ?? null,
            row_count: fields.row_count ?? null,
            size_bytes: fields.size_bytes ?? null,
            artifact_sha256: fields.sha256 ?? null,
          })
        : null;
    const completedAtMs = status === 'failed' ? Date.now() : null;
    return adminAdapter.execute(
      `INSERT INTO admin_jobs (
         id, tenant_id, job_type, status, current_step, config, result,
         result_object_key, error_message, created_by, created_at, updated_at,
         completed_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        id,
        tenantId,
        REPORT_JOB_TYPE,
        status,
        input.type,
        configJson,
        resultJson,
        fields.object_key_base ?? null,
        fields.error ?? null,
        requestedBy ?? 'system',
        now,
        now,
        completedAtMs,
        fields.expires_at ?? null,
      ]
    );
  };
  const load = async () => {
    const rawRow = (await adminAdapter.queryOne<AdminJobComplianceRow>(
      `SELECT ${REPORT_JOB_COLUMNS} FROM admin_jobs WHERE tenant_id = ? AND id = ? AND job_type = ?`,
      [tenantId, id, REPORT_JOB_TYPE]
    ))!;
    return fromAdminJobRow(rawRow);
  };

  let report: GeneratedReport;
  try {
    report = await generate(c, tenantId, input, adminAdapter);
    if (report.logCoverage) {
      parametersObj = { ...input.parameters, log_coverage: report.logCoverage };
      logCoverageHeaders(c)(report.logCoverage);
    }
  } catch (error) {
    const incomplete = logQueryErrorResponse(c, error);
    if (incomplete) return incomplete;
    if (error instanceof ReportUnavailableError) {
      if (error.message === 'access_review_not_found') {
        return createErrorResponse(c, AR_ERROR_CODES.ADMIN_RESOURCE_NOT_FOUND, {
          variables: { resource: 'access_review', id: input.parameters?.review_id ?? '' },
        });
      }
      return c.json(
        {
          error: error.message,
          error_description: 'This tenant keeps no audit log that can be queried',
        },
        409
      );
    }
    if (error instanceof ReportTooLargeError) {
      // Recorded as failed, so the attempt is part of the evidence trail too.
      await record('failed', { error: 'too_large' });
      await recordAdminOperationAudit(c, {
        action: 'compliance_report.failed',
        resourceType: 'compliance_report',
        resourceId: id,
        metadata: {
          type: input.type,
          error: 'too_large',
        },
      });
      return c.json(
        {
          error: 'report_too_large',
          error_description: 'The report has more rows than one report holds; narrow it',
          report: serializeReport(await load()),
        },
        422
      );
    }
    log.warn('Compliance report could not be generated', {
      type: input.type,
      errorType: error instanceof Error ? error.message : 'Unknown',
    });
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'The report cannot be generated now; try again',
      },
      503
    );
  }

  // The report is recorded first, not downloadable (generating), with where its file goes: a
  // file stored but never completed (an error, or a stop part way) is deleted from there, now or
  // by the retention task once the report's time is up.
  const keyBase = `compliance-reports/${tenantId}/${id}`;
  /**
   * Fails a report still generating, then removes its file: a report that completed meanwhile
   * (or whose state is unknown) keeps it. Removed now if possible; otherwise its file stays
   * referenced, due at once, for the retention task. Whether the report failed here.
   */
  const failNow = async (error: string): Promise<boolean> => {
    const failedAt = Date.now();
    const marked = await adminAdapter.execute(
      `UPDATE admin_jobs
          SET status = 'failed', error_message = ?, completed_at = ?, expires_at = ?, updated_at = ?
        WHERE tenant_id = ? AND id = ? AND job_type = ? AND status = 'generating'`,
      [error, failedAt, failedAt, failedAt, tenantId, id, REPORT_JOB_TYPE]
    );
    if ((marked.rowsAffected ?? 0) === 0) return false;
    const cleaned = await removeReportFile(c.env, adminAdapter, tenantId, keyBase, catalogId)
      .then(() => true)
      .catch(() => false);
    if (cleaned) {
      await adminAdapter
        .execute(
          `UPDATE admin_jobs SET result_object_key = NULL, object_catalog_id = NULL, updated_at = ?
            WHERE tenant_id = ? AND id = ? AND job_type = ? AND status = 'failed'`,
          [Date.now(), tenantId, id, REPORT_JOB_TYPE]
        )
        .catch(() => undefined);
    }
    return true;
  };
  let catalogId: string | null = null;
  let audited = false;
  try {
    await record('generating', {
      expires_at: now + REPORT_EXPIRY_DAYS * DAY_MS,
      object_key_base: keyBase,
      sha256: await sha256Hex(report.content),
      format: report.format,
      row_count: report.rowCount,
      size_bytes: new TextEncoder().encode(report.content).byteLength,
    });
  } catch (error) {
    log.warn('Compliance report could not be recorded', {
      type: input.type,
      errorType: error instanceof Error ? error.message : 'Unknown',
    });
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'The report cannot be stored now; try again',
      },
      503
    );
  }
  try {
    const artifact = await materializeEncryptedObjectArtifact(
      adminAdapter,
      c.env.EXPORT_ARTIFACTS,
      {
        tenantId,
        objectClass: 'admin_job_result',
        representation: report.format === 'csv' ? 'csv_projection' : 'canonical_json',
        objectKeyBase: `${keyBase}.${report.format}`,
        content: report.content,
        contentType: report.contentType,
        rootKeyHex: c.env.OBJECT_ENCRYPTION_ROOT_KEY,
        keyVersion: Number.parseInt(c.env.OBJECT_ENCRYPTION_KEY_VERSION || '1', 10) || 1,
      }
    );
    catalogId = artifact.catalogId;
    await adminAdapter.execute(
      `UPDATE admin_jobs SET object_catalog_id = ?, updated_at = ? WHERE tenant_id = ? AND id = ? AND job_type = ?`,
      [catalogId, Date.now(), tenantId, id, REPORT_JOB_TYPE]
    );
    // Downloadable only once its generation is audited.
    await recordAdminOperationAudit(c, {
      action: 'compliance_report.created',
      resourceType: 'compliance_report',
      resourceId: id,
      metadata: {
        type: input.type,
        format: report.format,
        row_count: report.rowCount,
      },
    });
    audited = true;
    const completedAt = Date.now();
    const completed = await adminAdapter
      .execute(
        `UPDATE admin_jobs SET status = 'completed', completed_at = ?, updated_at = ?
          WHERE tenant_id = ? AND id = ? AND job_type = ? AND status = 'generating'`,
        [completedAt, completedAt, tenantId, id, REPORT_JOB_TYPE]
      )
      .catch(() => null);
    // Not updated, or no answer (a retried statement may have done it already): completed
    // only if the report says so, with this file.
    if ((completed?.rowsAffected ?? 0) === 0) {
      const current = await adminAdapter.queryOne<{
        status: string;
        object_catalog_id: string | null;
      }>(
        `SELECT status, object_catalog_id FROM admin_jobs WHERE tenant_id = ? AND id = ? AND job_type = ?`,
        [tenantId, id, REPORT_JOB_TYPE],
        { consistencyClass: 'primary_required' }
      );
      if (current?.status !== 'completed' || current.object_catalog_id !== catalogId) {
        throw new Error('compliance_report_not_completed');
      }
    }
  } catch (error) {
    log.warn('Compliance report could not be stored', {
      type: input.type,
      errorType: error instanceof Error ? error.message : 'Unknown',
    });
    let failed = await failNow('storage_failed').catch(() => false);
    if (!failed) {
      // Completed after all (a statement answered late), or its state is unknown: its file
      // stays. A report found completed is answered as created.
      const rawRow = await adminAdapter
        .queryOne<AdminJobComplianceRow>(
          `SELECT ${REPORT_JOB_COLUMNS} FROM admin_jobs WHERE tenant_id = ? AND id = ? AND job_type = ?`,
          [tenantId, id, REPORT_JOB_TYPE],
          { consistencyClass: 'primary_required' }
        )
        .catch(() => null);
      const row = rawRow ? fromAdminJobRow(rawRow) : null;
      if (row?.status === 'completed') {
        applyReportLogCoverage(c, row);
        return c.json(serializeReport(row), 201);
      }
      // Failed here though its answer was lost: its file, still referenced and due, is left to
      // the retention task, but the failure is audited all the same.
      failed = row?.status === 'failed' && row.error_message === 'storage_failed';
    }
    // Its generation was audited: the audit says it failed after all.
    if (audited && failed) {
      await recordAdminOperationAudit(c, {
        action: 'compliance_report.failed',
        resourceType: 'compliance_report',
        resourceId: id,
        metadata: {
          type: input.type,
          error: 'storage_failed',
        },
      }).catch(() => undefined);
    }
    return c.json(
      {
        error: 'temporarily_unavailable',
        error_description: 'The report cannot be stored now; try again',
      },
      503
    );
  }
  return c.json(serializeReport(await load()), 201);
}

/** GET /api/admin/compliance/reports/:id/download */
export async function downloadComplianceReport(c: Context<{ Bindings: Env }>) {
  const tenantId = getTenantIdFromContext(c);
  const id = c.req.param('id')!;
  const rawRow = await reportsAdapter(c, tenantId).queryOne<AdminJobComplianceRow>(
    `SELECT ${REPORT_JOB_COLUMNS} FROM admin_jobs WHERE tenant_id = ? AND id = ? AND job_type = ?`,
    [tenantId, id, REPORT_JOB_TYPE]
  );
  const row = rawRow ? fromAdminJobRow(rawRow) : null;
  if (!row || !serializeReport(row).downloadable || !c.env.DB_ADMIN) {
    return reportNotFound(c, id);
  }
  const loaded = await loadCatalogObjectRepresentation(
    requireAdminDatabaseAdapter(c.env, 'compliance-reports'),
    c.env,
    {
      tenantId,
      objectCatalogId: row.object_catalog_id!,
      representation: row.format === 'csv' ? 'csv_projection' : 'canonical_json',
      expectedClass: 'admin_job_result',
      expectedBucketBinding: 'EXPORT_ARTIFACTS',
      allowPlaintextFallback: false,
    }
  );
  if (!loaded) return reportNotFound(c, id);
  // The file is the one generated: its hash is checked before it is handed out.
  if ((await sha256Hex(loaded.content)) !== row.artifact_sha256) {
    getLogger(c)
      .module('COMPLIANCE-REPORTS')
      .error('Compliance report content does not match its recorded hash', { reportId: id });
    return createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
  await recordAdminOperationAudit(c, {
    action: 'compliance_report.downloaded',
    resourceType: 'compliance_report',
    resourceId: id,
    metadata: {
      type: row.type,
      sha256: row.artifact_sha256,
    },
  });
  const extension = row.format === 'csv' ? 'csv' : 'json';
  let logCoverage: LogReadCoverage | undefined;
  try {
    logCoverage = storedLogCoverage(row);
  } catch (error) {
    return logQueryErrorResponse(c, error) ?? createErrorResponse(c, AR_ERROR_CODES.INTERNAL_ERROR);
  }
  return new Response(loaded.content, {
    status: 200,
    headers: {
      'Content-Type': `${row.format === 'csv' ? 'text/csv' : 'application/json'}; charset=utf-8`,
      'Content-Disposition': `attachment; filename="compliance-${row.type}-${row.id}.${extension}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      ...(logCoverage
        ? {
            'X-Authrim-Log-Consistency': logCoverage.consistency,
            'X-Authrim-Log-Complete': String(logCoverage.complete),
            'X-Authrim-Log-Pending-Deliveries': String(logCoverage.pending_deliveries),
          }
        : {}),
    },
  });
}
