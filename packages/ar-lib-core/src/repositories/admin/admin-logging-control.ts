import { createLoggingId } from '@authrim/ar-lib-logging/contract';
import {
  buildLogChunkManifestObjectKey,
  detectLogCatalogRepairFindings,
  executeSafeLogCatalogRepairs,
  type LogCatalogRepairFinding,
  type LogCatalogRepairManifestRow,
  type LogCatalogRepairObjectRow,
} from '@authrim/ar-lib-logging/chunks';
import type { DatabaseAdapter, TransactionContext } from '../../db/adapter';
import { listCapturingTenantBackupTenantKeys } from '../../services/tenant-portability/r2-generation-retention';

export interface AdminLoggingCriticalDestinationRow {
  id: string;
  name: string;
  display_name: string;
  provider: string;
  lifecycle_status: string;
  health_status: string;
  critical_allowed: number;
  default_fallback_eligible: number;
  last_health_check_at: number | string | null;
  version: number | string;
}

export interface AdminLoggingDestinationOverrideViewRow {
  id: string;
  tenant_id: string | null;
  log_type: string;
  plane: string;
  destination_id: string;
  destination_name: string | null;
  destination_health_status: string | null;
  enabled: number | string;
  managed_by: string;
  change_protection: string;
  approval_policy_id: string | null;
  policy_hash: string | null;
  updated_at: number | string;
  version: number | string;
}

export type AdminLoggingPolicyAssignmentViewRow = AdminLoggingDestinationOverrideViewRow;

export interface AdminLoggingCriticalPolicyRow {
  id: string;
  policy_key: string;
  destination_id: string;
  destination_name: string | null;
  destination_health_status: string | null;
  critical_allowed: number | string;
  default_fallback_eligible: number | string;
  failure_mode: string;
  change_protection: string;
  approval_policy_id: string | null;
  status: string;
  updated_at: number | string;
  version: number | string;
}

export interface AdminLoggingSensitiveDetailPolicyRow {
  id: string;
  log_type: string;
  plane: string;
  destination_id: string;
  destination_name: string | null;
  destination_health_status: string | null;
  chunking_enabled: number | string;
  encryption_required: number | string;
  read_audit_required: number | string;
  status: string;
  updated_at: number | string;
  version: number | string;
}

export interface SensitiveDetailIndexSummaryRow {
  object_class: string;
  total: number | string;
  last_created_at: number | string | null;
}

export interface AdminAuditCoverageStatusRowInput {
  operation_id: string;
  surface: string;
  required_audit: string;
  criticality: string;
  status: string;
  first_seen_at: number;
  last_seen_at: number;
  updated_at: number;
}

export interface AdminLoggingCriticalPolicyState {
  summary: {
    critical_destination_count: number;
    failing_destination_count: number;
    critical_assignment_count: number;
    unprotected_assignment_count: number;
  };
  destinations: AdminLoggingCriticalDestinationRow[];
  policies: AdminLoggingCriticalPolicyRow[];
  assignments: AdminLoggingDestinationOverrideViewRow[];
}

export interface AdminLoggingSensitiveDetailPolicyState {
  summary: {
    chunked: boolean;
    encrypted: boolean;
    assignment_count: number;
    policy_count: number;
    indexed_object_class_count: number;
  };
  policies: AdminLoggingSensitiveDetailPolicyRow[];
  assignments: AdminLoggingDestinationOverrideViewRow[];
  index_summary: SensitiveDetailIndexSummaryRow[];
}

interface StoredDestinationOverrideEntry {
  id: string;
  tenant_id: string | null;
  log_type: string;
  plane: string;
  destination_id: string;
  fallback_policy_id: string | null;
  enabled: number | string;
  managed_by: string;
  change_protection: string;
  approval_policy_id: string | null;
  policy_hash: string | null;
  created_by?: string | null;
  updated_by?: string | null;
  created_at?: number | string;
  updated_at: number | string;
  version: number | string;
}

interface DestinationOverridesCarrierRow {
  id: string;
  name: string;
  health_status: string;
  overrides_json: string | null;
}

interface SettingsDocumentRow {
  id: string;
  category_or_key: string;
  status: string;
  document_json: string;
  revision: number | string;
  updated_at: number | string;
}

interface LogCatalogRepairObjectDbRow {
  id: string;
  tenant_key: string;
  log_type: string;
  plane: string;
  object_key: string;
  status: 'pending' | 'committed' | 'orphan_candidate' | 'deleted';
  record_count: number | string;
  byte_count: number | string;
  checksum_sha256: string | null;
  created_at: number | string;
  committed_at: number | string | null;
}

interface LogCatalogRepairManifestDbRow {
  tenant_key: string;
  log_type: string;
  plane: string;
  bucket_start_at: number | string;
  shard: string;
  status: 'pending' | 'committed' | 'repair_needed';
}

const COVERAGE_SCOPE_ID = '__platform__';
const COVERAGE_NAMESPACE = 'audit_coverage';

function toInteger(value: unknown, defaultValue = 0): number {
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(parsed) ? parsed : defaultValue;
}

function parseJsonObject(value: string | null | undefined): Record<string, unknown> {
  if (!value) {
    return {};
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseOverridesJson(value: string | null | undefined): StoredDestinationOverrideEntry[] {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as unknown;
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter(
      (entry): entry is StoredDestinationOverrideEntry =>
        Boolean(entry) &&
        typeof entry === 'object' &&
        !Array.isArray(entry) &&
        typeof (entry as { id?: unknown }).id === 'string' &&
        typeof (entry as { log_type?: unknown }).log_type === 'string' &&
        typeof (entry as { plane?: unknown }).plane === 'string'
    );
  } catch {
    return [];
  }
}

function mapRepairObjectRow(row: LogCatalogRepairObjectDbRow): LogCatalogRepairObjectRow {
  return {
    id: row.id,
    tenantKey: row.tenant_key,
    logType: row.log_type as LogCatalogRepairObjectRow['logType'],
    plane: row.plane as LogCatalogRepairObjectRow['plane'],
    objectKey: row.object_key,
    status: row.status,
    recordCount: toInteger(row.record_count),
    byteCount: toInteger(row.byte_count),
    checksumSha256: row.checksum_sha256,
    createdAt: toInteger(row.created_at),
    committedAt: row.committed_at === null ? null : toInteger(row.committed_at),
  };
}

function mapRepairManifestRow(row: LogCatalogRepairManifestDbRow): LogCatalogRepairManifestRow {
  return {
    tenantKey: row.tenant_key,
    logType: row.log_type as LogCatalogRepairManifestRow['logType'],
    plane: row.plane as LogCatalogRepairManifestRow['plane'],
    bucketStartAt: toInteger(row.bucket_start_at),
    shard: row.shard,
    status: row.status,
  };
}

async function upsertCoverageStatus(
  tx: TransactionContext,
  row: AdminAuditCoverageStatusRowInput
): Promise<void> {
  const existing = await tx.queryOne<{ value_json: string | null }>(
    `SELECT value_json
     FROM admin_coordination_state
     WHERE scope_id = ? AND namespace = ? AND state_key = ?`,
    [COVERAGE_SCOPE_ID, COVERAGE_NAMESPACE, row.operation_id]
  );
  const existingDoc = parseJsonObject(existing?.value_json);
  const firstSeenAt =
    typeof existingDoc.first_seen_at === 'number' && Number.isFinite(existingDoc.first_seen_at)
      ? existingDoc.first_seen_at
      : row.first_seen_at;
  const valueJson = JSON.stringify({
    route: row.surface,
    method: '*',
    required_audit: row.required_audit,
    criticality: row.criticality,
    first_seen_at: firstSeenAt,
    last_seen_at: row.last_seen_at,
  });

  await tx.execute(
    `INSERT INTO admin_coordination_state (
       scope_id, namespace, state_key, status, epoch_or_version, value_json, updated_at
     ) VALUES (?, ?, ?, ?, 1, ?, ?)
     ON CONFLICT (scope_id, namespace, state_key) DO UPDATE SET
       status = excluded.status,
       epoch_or_version = admin_coordination_state.epoch_or_version + 1,
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
    [COVERAGE_SCOPE_ID, COVERAGE_NAMESPACE, row.operation_id, row.status, valueJson, row.updated_at]
  );
}

export class AdminLoggingControlRepository {
  constructor(private readonly adapter: DatabaseAdapter) {}

  /** When the coverage rows were last written by a check; null before the first check. */
  async readCoverageLastCheckedAt(): Promise<number | null> {
    const row = await this.adapter.queryOne<{ last_checked_at: number | string | null }>(
      `SELECT MAX(updated_at) AS last_checked_at
       FROM admin_coordination_state
       WHERE namespace = ?`,
      [COVERAGE_NAMESPACE]
    );
    const raw = row?.last_checked_at;
    if (typeof raw === 'number' && Number.isSafeInteger(raw)) return raw;
    if (typeof raw === 'string' && /^(0|[1-9][0-9]*)$/.test(raw)) return Number(raw);
    return null;
  }

  /** `tenantId` limits the tenant-level assignments to that tenant's; omitted, it is every tenant's. */
  async loadCriticalPolicy(tenantId?: string): Promise<AdminLoggingCriticalPolicyState> {
    const destinations = await this.adapter.query<AdminLoggingCriticalDestinationRow>(
      `SELECT id, name, display_name, provider, lifecycle_status, health_status,
              critical_allowed, default_fallback_eligible, last_health_check_at, version
       FROM admin_destinations
       WHERE deleted_at IS NULL AND critical_allowed = 1
       ORDER BY name ASC
       LIMIT 100`
    );
    const allDestinations = await this.adapter.query<DestinationOverridesCarrierRow>(
      `SELECT id, name, health_status, overrides_json
       FROM admin_destinations
       WHERE deleted_at IS NULL
         ${tenantId === undefined ? '' : "AND (scope_type IN ('platform', 'shared') OR (scope_type = 'tenant' AND scope_id = ?))"}
       ORDER BY name ASC`,
      tenantId === undefined ? [] : [tenantId]
    );
    const destinationMetaById = new Map<string, { name: string; health_status: string }>();
    for (const dest of allDestinations) {
      destinationMetaById.set(dest.id, { name: dest.name, health_status: dest.health_status });
    }
    for (const dest of destinations) {
      destinationMetaById.set(dest.id, { name: dest.name, health_status: dest.health_status });
    }

    const assignments: AdminLoggingDestinationOverrideViewRow[] = [];
    for (const dest of allDestinations) {
      for (const entry of parseOverridesJson(dest.overrides_json)) {
        if (toInteger(entry.enabled) !== 1) {
          continue;
        }
        const isCritical =
          ['audit', 'admin_audit', 'security', 'pii'].includes(entry.log_type) ||
          entry.plane === 'sensitive_detail';
        if (!isCritical) {
          continue;
        }
        if (tenantId !== undefined && entry.tenant_id !== tenantId) {
          continue;
        }
        const targetId = entry.destination_id || dest.id;
        const meta = destinationMetaById.get(targetId);
        assignments.push({
          id: entry.id,
          tenant_id: entry.tenant_id ?? null,
          log_type: entry.log_type,
          plane: entry.plane,
          destination_id: targetId,
          destination_name: meta?.name ?? dest.name ?? null,
          destination_health_status: meta?.health_status ?? dest.health_status ?? null,
          enabled: toInteger(entry.enabled),
          managed_by: entry.managed_by,
          change_protection: entry.change_protection,
          approval_policy_id: entry.approval_policy_id ?? null,
          policy_hash: entry.policy_hash ?? null,
          updated_at: entry.updated_at,
          version: entry.version,
        });
      }
    }
    assignments.sort(
      (left, right) =>
        left.log_type.localeCompare(right.log_type) ||
        left.plane.localeCompare(right.plane) ||
        String(left.tenant_id ?? '').localeCompare(String(right.tenant_id ?? ''))
    );
    const boundedAssignments = assignments.slice(0, 100);

    const policyDocs = await this.adapter.query<SettingsDocumentRow>(
      `SELECT id, category_or_key, status, document_json, revision, updated_at
       FROM settings_documents
       WHERE doc_kind = 'logging_critical_policy'
         AND deleted_at IS NULL
       ORDER BY updated_at DESC
       LIMIT 100`
    );
    const policies: AdminLoggingCriticalPolicyRow[] = policyDocs.map((row) => {
      const doc = parseJsonObject(row.document_json);
      const destinationId =
        typeof doc.destination_id === 'string'
          ? doc.destination_id
          : row.category_or_key.replace(/^destination:/, '');
      const meta = destinationMetaById.get(destinationId);
      return {
        id: row.id,
        policy_key: typeof doc.policy_key === 'string' ? doc.policy_key : row.category_or_key,
        destination_id: destinationId,
        destination_name: meta?.name ?? null,
        destination_health_status: meta?.health_status ?? null,
        critical_allowed: toInteger(doc.critical_allowed),
        default_fallback_eligible: toInteger(doc.default_fallback_eligible),
        failure_mode: typeof doc.failure_mode === 'string' ? doc.failure_mode : 'platform_default',
        change_protection:
          typeof doc.change_protection === 'string' ? doc.change_protection : 'confirm',
        approval_policy_id:
          typeof doc.approval_policy_id === 'string' ? doc.approval_policy_id : null,
        status: row.status,
        updated_at: row.updated_at,
        version: row.revision,
      };
    });

    const failingDestinationCount = destinations.filter((destination) =>
      ['degraded', 'failing', 'unreachable'].includes(destination.health_status)
    ).length;
    const unprotectedAssignmentCount = boundedAssignments.filter(
      (assignment) =>
        !destinations.some((destination) => destination.id === assignment.destination_id)
    ).length;

    return {
      summary: {
        critical_destination_count: destinations.length,
        failing_destination_count: failingDestinationCount,
        critical_assignment_count: boundedAssignments.length,
        unprotected_assignment_count: unprotectedAssignmentCount,
      },
      destinations,
      policies,
      assignments: boundedAssignments,
    };
  }

  async updateCriticalPolicy(input: {
    destinationId: string;
    criticalAllowed: boolean;
    defaultFallbackEligible: boolean;
    actorId?: string | null;
    now: number;
  }): Promise<{ version: number }> {
    return this.adapter.transaction(async (tx) => {
      const destination = await tx.queryOne<{ version: number | string }>(
        `SELECT version
         FROM admin_destinations
         WHERE id = ? AND deleted_at IS NULL`,
        [input.destinationId]
      );
      const currentVersion = toInteger(destination?.version, 1);

      await tx.execute(
        `UPDATE admin_destinations
         SET critical_allowed = ?, default_fallback_eligible = ?,
             updated_by = ?, updated_at = ?, version = version + 1
         WHERE id = ? AND deleted_at IS NULL`,
        [
          input.criticalAllowed ? 1 : 0,
          input.defaultFallbackEligible ? 1 : 0,
          input.actorId ?? null,
          input.now,
          input.destinationId,
        ]
      );

      const policyKey = `destination:${input.destinationId}`;
      const existingPolicy = await tx.queryOne<{
        id: string;
        revision: number | string;
        document_json?: string;
      }>(
        `SELECT id, revision, document_json
         FROM settings_documents
         WHERE doc_kind = 'logging_critical_policy' AND category_or_key = ?`,
        [policyKey]
      );
      const existingDoc = parseJsonObject(existingPolicy?.document_json);
      const documentJson = JSON.stringify({
        policy_key: policyKey,
        destination_id: input.destinationId,
        critical_allowed: input.criticalAllowed ? 1 : 0,
        default_fallback_eligible: input.defaultFallbackEligible ? 1 : 0,
        failure_mode:
          typeof existingDoc.failure_mode === 'string'
            ? existingDoc.failure_mode
            : 'platform_default',
        change_protection: 'confirm',
        approval_policy_id:
          typeof existingDoc.approval_policy_id === 'string'
            ? existingDoc.approval_policy_id
            : null,
      });

      if (existingPolicy) {
        await tx.execute(
          `UPDATE settings_documents
           SET status = 'active',
               deleted_at = NULL,
               document_json = ?,
               revision = revision + 1,
               updated_by = ?,
               updated_at = ?
           WHERE id = ?`,
          [documentJson, input.actorId ?? null, input.now, existingPolicy.id]
        );
      } else {
        await tx.execute(
          `INSERT INTO settings_documents (
            id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
            status, document_json, revision, created_by, updated_by, created_at, updated_at
          ) VALUES (?, 'logging_critical_policy', 'platform', 'platform', 'platform', ?, 'active', ?, 1, ?, ?, ?, ?)`,
          [
            createLoggingId('pol', input.now),
            policyKey,
            documentJson,
            input.actorId ?? null,
            input.actorId ?? null,
            input.now,
            input.now,
          ]
        );
      }

      return { version: currentVersion + 1 };
    });
  }

  /** `tenantId` limits the assignments and the index summary to that tenant's. */
  async loadSensitiveDetailPolicy(
    tenantId?: string
  ): Promise<AdminLoggingSensitiveDetailPolicyState> {
    const allDestinations = await this.adapter.query<DestinationOverridesCarrierRow>(
      `SELECT id, name, health_status, overrides_json
       FROM admin_destinations
       WHERE deleted_at IS NULL
         ${tenantId === undefined ? '' : "AND (scope_type IN ('platform', 'shared') OR (scope_type = 'tenant' AND scope_id = ?))"}
       ORDER BY name ASC`,
      tenantId === undefined ? [] : [tenantId]
    );
    const destinationMetaById = new Map<string, { name: string; health_status: string }>();
    for (const dest of allDestinations) {
      destinationMetaById.set(dest.id, { name: dest.name, health_status: dest.health_status });
    }

    const assignments: AdminLoggingDestinationOverrideViewRow[] = [];
    for (const dest of allDestinations) {
      for (const entry of parseOverridesJson(dest.overrides_json)) {
        if (entry.plane !== 'sensitive_detail') {
          continue;
        }
        if (tenantId !== undefined && entry.tenant_id !== tenantId) {
          continue;
        }
        const targetId = entry.destination_id || dest.id;
        const meta = destinationMetaById.get(targetId);
        assignments.push({
          id: entry.id,
          tenant_id: entry.tenant_id ?? null,
          log_type: entry.log_type,
          plane: entry.plane,
          destination_id: targetId,
          destination_name: meta?.name ?? dest.name ?? null,
          destination_health_status: meta?.health_status ?? dest.health_status ?? null,
          enabled: toInteger(entry.enabled),
          managed_by: entry.managed_by,
          change_protection: entry.change_protection,
          approval_policy_id: entry.approval_policy_id ?? null,
          policy_hash: entry.policy_hash ?? null,
          updated_at: entry.updated_at,
          version: entry.version,
        });
      }
    }
    assignments.sort(
      (left, right) =>
        left.log_type.localeCompare(right.log_type) ||
        String(left.tenant_id ?? '').localeCompare(String(right.tenant_id ?? ''))
    );
    const boundedAssignments = assignments.slice(0, 100);

    const policyDocs = await this.adapter.query<SettingsDocumentRow>(
      `SELECT id, category_or_key, status, document_json, revision, updated_at
       FROM settings_documents
       WHERE doc_kind = 'logging_sensitive_detail_policy'
         AND deleted_at IS NULL
       ORDER BY category_or_key ASC
       LIMIT 100`
    );
    const policies: AdminLoggingSensitiveDetailPolicyRow[] = policyDocs.map((row) => {
      const doc = parseJsonObject(row.document_json);
      const [keyLogType = '', keyPlane = 'sensitive_detail'] = row.category_or_key.split(':');
      const destinationId = typeof doc.destination_id === 'string' ? doc.destination_id : '';
      const meta = destinationMetaById.get(destinationId);
      return {
        id: row.id,
        log_type: typeof doc.log_type === 'string' ? doc.log_type : keyLogType,
        plane: typeof doc.plane === 'string' ? doc.plane : keyPlane,
        destination_id: destinationId,
        destination_name: meta?.name ?? null,
        destination_health_status: meta?.health_status ?? null,
        chunking_enabled: doc.chunking_enabled === undefined ? 1 : toInteger(doc.chunking_enabled),
        encryption_required:
          doc.encryption_required === undefined ? 1 : toInteger(doc.encryption_required),
        read_audit_required:
          doc.read_audit_required === undefined ? 1 : toInteger(doc.read_audit_required),
        status: row.status,
        updated_at: row.updated_at,
        version: row.revision,
      };
    });

    const indexSummary = await this.adapter.query<SensitiveDetailIndexSummaryRow>(
      `SELECT object_class, COUNT(*) AS total, MAX(created_at) AS last_created_at
       FROM log_chunk_record_index
       WHERE index_kind = 'sensitive_detail'
         AND status <> 'deleted'
         AND deleted_at IS NULL
         ${tenantId === undefined ? '' : 'AND tenant_id = ?'}
       GROUP BY object_class
       ORDER BY object_class ASC
       LIMIT 100`,
      tenantId === undefined ? [] : [tenantId]
    );

    return {
      summary: {
        chunked: true,
        encrypted: true,
        assignment_count: boundedAssignments.length,
        policy_count: policies.length,
        indexed_object_class_count: indexSummary.length,
      },
      policies,
      assignments: boundedAssignments,
      index_summary: indexSummary,
    };
  }

  async updateSensitiveDetailPolicy(input: {
    logType: string;
    destinationId: string;
    enabled: boolean;
    actorId?: string | null;
    now: number;
  }): Promise<{
    id: string;
    version: number;
    created: boolean;
    previous: {
      id: string;
      destination_id: string;
      enabled: number | string;
      version: number | string;
    } | null;
  }> {
    return this.adapter.transaction(async (tx) => {
      const destinations = await tx.query<{ id: string; overrides_json: string | null }>(
        `SELECT id, overrides_json
         FROM admin_destinations
         WHERE deleted_at IS NULL`
      );
      let currentOwnerId: string | null = null;
      let current: StoredDestinationOverrideEntry | null = null;
      for (const dest of destinations) {
        for (const entry of parseOverridesJson(dest.overrides_json)) {
          if (
            (entry.tenant_id === null || entry.tenant_id === undefined) &&
            entry.log_type === input.logType &&
            entry.plane === 'sensitive_detail'
          ) {
            if (!current || toInteger(entry.updated_at) >= toInteger(current.updated_at)) {
              current = entry;
              currentOwnerId = dest.id;
            }
          }
        }
      }

      const id = current?.id ?? createLoggingId('pol', input.now);
      const version = toInteger(current?.version, 0) + 1;
      const nextEntry: StoredDestinationOverrideEntry = {
        id,
        tenant_id: null,
        log_type: input.logType,
        plane: 'sensitive_detail',
        destination_id: input.destinationId,
        fallback_policy_id: current?.fallback_policy_id ?? null,
        enabled: input.enabled ? 1 : 0,
        managed_by: 'platform',
        change_protection: 'confirm',
        approval_policy_id: current?.approval_policy_id ?? null,
        policy_hash: current?.policy_hash ?? null,
        created_by: current?.created_by ?? input.actorId ?? null,
        updated_by: input.actorId ?? null,
        created_at: current?.created_at ?? input.now,
        updated_at: input.now,
        version,
      };

      if (currentOwnerId && currentOwnerId !== input.destinationId) {
        const previousDest = destinations.find((dest) => dest.id === currentOwnerId);
        const remaining = parseOverridesJson(previousDest?.overrides_json).filter(
          (entry) => entry.id !== id
        );
        await tx.execute(
          `UPDATE admin_destinations
           SET overrides_json = ?, updated_at = ?
           WHERE id = ?`,
          [JSON.stringify(remaining), input.now, currentOwnerId]
        );
      }

      const targetDest = destinations.find((dest) => dest.id === input.destinationId);
      const targetOverrides = parseOverridesJson(targetDest?.overrides_json).filter(
        (entry) => entry.id !== id
      );
      targetOverrides.push(nextEntry);
      await tx.execute(
        `UPDATE admin_destinations
         SET overrides_json = ?, updated_at = ?
         WHERE id = ?`,
        [JSON.stringify(targetOverrides), input.now, input.destinationId]
      );

      await tx.execute(
        `INSERT INTO admin_config_history (
          id, tenant_id, resource_type, resource_id, tier_or_scope, log_type, plane,
          before_json, after_json, previous_version, next_version,
          actor_id, change_reason, status, metadata_json, created_at, updated_at, committed_at
        ) VALUES (?, 'platform', 'logging_destination_override', ?, 'platform', ?, 'sensitive_detail', ?, ?, ?, ?, ?, ?, 'committed', ?, ?, ?, ?)`,
        [
          createLoggingId('loh', input.now),
          id,
          input.logType,
          current
            ? JSON.stringify({
                destination_id: current.destination_id,
                fallback_policy_id: current.fallback_policy_id,
                enabled: toInteger(current.enabled),
                change_protection: current.change_protection,
                approval_policy_id: current.approval_policy_id,
                policy_hash: current.policy_hash,
                version: toInteger(current.version),
              })
            : null,
          JSON.stringify({
            destination_id: input.destinationId,
            fallback_policy_id: nextEntry.fallback_policy_id,
            enabled: nextEntry.enabled,
            change_protection: 'confirm',
            approval_policy_id: nextEntry.approval_policy_id,
            policy_hash: nextEntry.policy_hash,
            version,
          }),
          current ? toInteger(current.version) : null,
          version,
          input.actorId ?? null,
          current ? 'update' : 'create',
          JSON.stringify({ surface: 'admin_logging_sensitive_detail_policy' }),
          input.now,
          input.now,
          input.now,
        ]
      );

      const categoryKey = `${input.logType}:sensitive_detail`;
      const existingPolicy = await tx.queryOne<{
        id: string;
        revision: number | string;
        document_json?: string;
      }>(
        `SELECT id, revision, document_json
         FROM settings_documents
         WHERE doc_kind = 'logging_sensitive_detail_policy'
           AND category_or_key = ?
           AND deleted_at IS NULL`,
        [categoryKey]
      );
      const existingDoc = parseJsonObject(existingPolicy?.document_json);
      const documentJson = JSON.stringify({
        log_type: input.logType,
        plane: 'sensitive_detail',
        destination_id: input.destinationId,
        chunking_enabled:
          existingDoc.chunking_enabled === undefined ? 1 : toInteger(existingDoc.chunking_enabled),
        encryption_required:
          existingDoc.encryption_required === undefined
            ? 1
            : toInteger(existingDoc.encryption_required),
        read_audit_required:
          existingDoc.read_audit_required === undefined
            ? 1
            : toInteger(existingDoc.read_audit_required),
      });

      if (existingPolicy) {
        await tx.execute(
          `UPDATE settings_documents
           SET status = ?,
               document_json = ?,
               revision = revision + 1,
               updated_by = ?,
               updated_at = ?
           WHERE id = ?`,
          [
            input.enabled ? 'active' : 'disabled',
            documentJson,
            input.actorId ?? null,
            input.now,
            existingPolicy.id,
          ]
        );
      } else {
        await tx.execute(
          `INSERT INTO settings_documents (
            id, doc_kind, scope_kind, tenant_id, scope_id, category_or_key,
            status, document_json, revision, created_by, updated_by, created_at, updated_at
          ) VALUES (?, 'logging_sensitive_detail_policy', 'platform', 'platform', 'platform', ?, ?, ?, 1, ?, ?, ?, ?)`,
          [
            createLoggingId('pol', input.now),
            categoryKey,
            input.enabled ? 'active' : 'disabled',
            documentJson,
            input.actorId ?? null,
            input.actorId ?? null,
            input.now,
            input.now,
          ]
        );
      }

      return { id, version, created: !current, previous: current ?? null };
    });
  }

  async upsertCoverageStatuses(rows: AdminAuditCoverageStatusRowInput[]): Promise<void> {
    await this.adapter.transaction(async (tx) => {
      for (const row of rows) {
        await upsertCoverageStatus(tx, row);
      }
    });
  }

  async detectCatalogRepairFindings(input: {
    now: number;
    limit: number;
    pendingTtlMs: number;
    /** Looked at before the limit, so that other tenants' rows cannot push this tenant's out. */
    tenantKey?: string | null;
  }): Promise<LogCatalogRepairFinding[]> {
    const tenantCondition = input.tenantKey ? 'AND tenant_key = ?' : '';
    const tenantParams = input.tenantKey ? [input.tenantKey] : [];
    const objectRows = await this.adapter.query<LogCatalogRepairObjectDbRow>(
      `SELECT id, tenant_key, log_type, plane, object_key, status, record_count, byte_count,
              checksum_sha256, created_at, committed_at
       FROM log_object_catalog
       WHERE object_kind IN ('chunk', 'manifest', 'dlq_payload', 'export_artifact')
         AND status IN ('pending', 'orphan_candidate', 'committed') ${tenantCondition}
       ORDER BY created_at DESC
       LIMIT ?`,
      [...tenantParams, input.limit]
    );
    const manifestRows = await this.adapter.query<LogCatalogRepairManifestDbRow>(
      `SELECT tenant_key, log_type, plane, bucket_start_at, shard, status
       FROM log_object_catalog
       WHERE object_kind = 'chunk_manifest'
         AND status IN ('committed', 'repair_needed') ${tenantCondition}
       ORDER BY bucket_start_at DESC
       LIMIT ?`,
      [...tenantParams, input.limit]
    );

    return detectLogCatalogRepairFindings({
      objects: objectRows.map(mapRepairObjectRow),
      manifests: manifestRows.map(mapRepairManifestRow),
      now: input.now,
      pendingTtlMs: input.pendingTtlMs,
    });
  }

  async applySafeCatalogRepairs(
    findings: readonly LogCatalogRepairFinding[],
    now: number
  ): Promise<Awaited<ReturnType<typeof executeSafeLogCatalogRepairs>>> {
    // Repairs that rewrite record index rows wait while the tenant's backup export captures them.
    const capturing = await listCapturingTenantBackupTenantKeys(this.adapter);
    const held = findings.filter(
      (finding) =>
        capturing.has(finding.tenantKey) &&
        (finding.action === 'mark_orphan_candidate' || finding.action === 'delete_orphan_indexes')
    );
    const result = await this.executeSafeCatalogRepairs(
      findings.filter((finding) => !held.includes(finding)),
      now
    );
    return {
      ...result,
      skipped: [
        ...result.skipped,
        ...held.map((finding) => ({ finding, reason: 'backup_snapshot_active' as const })),
      ],
    };
  }

  private async executeSafeCatalogRepairs(
    findings: readonly LogCatalogRepairFinding[],
    now: number
  ): Promise<Awaited<ReturnType<typeof executeSafeLogCatalogRepairs>>> {
    return executeSafeLogCatalogRepairs({
      findings,
      now,
      executor: {
        markObjectOrphanCandidate: async (objectCatalogId, repairedAt) => {
          await this.adapter.transaction(async (tx) => {
            await tx.execute(
              `UPDATE log_object_catalog
               SET status = 'orphan_candidate',
                   updated_at = ?
               WHERE id = ? AND status = 'pending'`,
              [repairedAt, objectCatalogId]
            );
            await tx.execute(
              `UPDATE log_chunk_record_index
               SET status = 'deleted'
               WHERE object_catalog_id = ? AND index_kind = 'log_record' AND status = 'pending'`,
              [objectCatalogId]
            );
            await tx.execute(
              `INSERT INTO logging_delivery_events (
                id, record_kind, tenant_key, destination_id, log_type, plane, lane, status,
                attempt_count, error_class, object_catalog_id, created_at, updated_at, metadata
              )
              SELECT ?, 'delivery_event', tenant_key, NULL, log_type, plane, 'default', 'delivered',
                     0, NULL, id, ?, ?, ?
              FROM log_object_catalog
              WHERE id = ?`,
              [
                createLoggingId('lde', repairedAt),
                repairedAt,
                repairedAt,
                JSON.stringify({ action: 'catalog_repair.mark_orphan_candidate' }),
                objectCatalogId,
              ]
            );
          });
        },
        deleteRecordIndexesForObject: async (objectCatalogId, repairedAt) => {
          await this.adapter.transaction(async (tx) => {
            await tx.execute(
              `UPDATE log_chunk_record_index
               SET status = 'deleted'
               WHERE object_catalog_id = ? AND index_kind = 'log_record' AND status <> 'deleted'`,
              [objectCatalogId]
            );
            await tx.execute(
              `INSERT INTO logging_delivery_events (
                id, record_kind, tenant_key, destination_id, log_type, plane, lane, status,
                attempt_count, error_class, object_catalog_id, created_at, updated_at, metadata
              )
              SELECT ?, 'delivery_event', tenant_key, NULL, log_type, plane, 'default', 'delivered',
                     0, NULL, id, ?, ?, ?
              FROM log_object_catalog
              WHERE id = ?`,
              [
                createLoggingId('lde', repairedAt),
                repairedAt,
                repairedAt,
                JSON.stringify({ action: 'catalog_repair.delete_orphan_indexes' }),
                objectCatalogId,
              ]
            );
          });
        },
        enqueueManifestRegeneration: async (finding, repairedAt) => {
          const bucketStartAt = finding.bucketStartAt ?? repairedAt;
          const shard = finding.shard ?? 'shard-00';
          const manifestObjectKey = buildLogChunkManifestObjectKey({
            tenantKey: finding.tenantKey,
            logType: finding.logType,
            plane: finding.plane,
            bucketStartAt,
            shard,
          });
          await this.adapter.transaction(async (tx) => {
            const existing = await tx.queryOne<{ id: string }>(
              `SELECT id
               FROM log_object_catalog
               WHERE object_kind = 'chunk_manifest'
                 AND tenant_key = ?
                 AND log_type = ?
                 AND plane = ?
                 AND bucket_start_at = ?
                 AND shard = ?`,
              [finding.tenantKey, finding.logType, finding.plane, bucketStartAt, shard]
            );
            if (existing) {
              await tx.execute(
                `UPDATE log_object_catalog
                 SET status = 'repair_needed',
                     updated_at = ?
                 WHERE id = ?`,
                [repairedAt, existing.id]
              );
              return;
            }

            await tx.execute(
              `INSERT INTO log_object_catalog (
                id, object_kind, tenant_key, log_type, plane, bucket_start_at, bucket_end_at, shard,
                object_key, chunk_count, record_count, byte_count, checksum_sha256, status,
                created_at, updated_at
              ) VALUES (?, 'chunk_manifest', ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, 'repair_needed', ?, ?)
              ON CONFLICT (tenant_key, log_type, plane, bucket_start_at, shard)
              WHERE object_kind = 'chunk_manifest'
              DO UPDATE SET
                status = 'repair_needed',
                updated_at = excluded.updated_at`,
              [
                createLoggingId('man', repairedAt),
                finding.tenantKey,
                finding.logType,
                finding.plane,
                bucketStartAt,
                bucketStartAt + 60 * 60 * 1000,
                shard,
                manifestObjectKey,
                'repair-needed',
                repairedAt,
                repairedAt,
              ]
            );
          });
        },
      },
    });
  }
}
