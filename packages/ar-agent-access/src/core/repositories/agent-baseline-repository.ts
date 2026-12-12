import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core/db/adapter';
import {
  prepareAdminAgentAuditStatements,
  type AdminAgentAuditWrite,
  type AdminAgentAuditWriter,
} from '../audit';
import type {
  AgentBaselineDefinition,
  AgentBaselineDriftStatus,
  AgentBaselineEnforcement,
  AgentBaselineMode,
  AgentConfigurationTemplateType,
} from '../baseline';
import type { JsonObject } from '../types';

export interface AgentConfigurationTemplateRecord {
  id: string;
  version: number;
  sourceTenantId: string;
  templateType: AgentConfigurationTemplateType;
  sourceObjectId: string;
  sourceObjectVersion: number;
  definition: JsonObject;
  definitionDigest: string;
  status: 'active' | 'retired';
  publishedBy: string;
  publishedAt: number;
}

export interface AgentTemplateCopyRecord {
  id: string;
  templateId: string;
  templateVersion: number;
  targetTenantId: string;
  targetObjectId: string;
  targetObjectVersion: number;
  targetObjectStatus: 'inactive';
  bulkPlanId: string;
  bulkPlanVersion: number;
  copiedBy: string;
  copiedAt: number;
}

export interface AgentBaselineRecord {
  id: string;
  version: number;
  controlTenantId: string;
  name: string;
  mode: AgentBaselineMode;
  enforcement: AgentBaselineEnforcement;
  definition: AgentBaselineDefinition;
  definitionDigest: string;
  status: 'active' | 'archived';
  createdBy: string;
  createdAt: number;
}

export interface AgentBaselineAssignmentRecord {
  id: string;
  baselineId: string;
  baselineVersion: number;
  tenantId: string;
  sourceBulkPlanId: string;
  sourceBulkPlanVersion: number;
  assignedBy: string;
  assignedAt: number;
  lastEvaluatedAt?: number;
  driftStatus?: AgentBaselineDriftStatus;
  driftDigest?: string;
  remediationBulkPlanId?: string;
  remediationBulkPlanVersion?: number;
  remediationDriftDigest?: string;
  remediationRequestedAt?: number;
}

export interface AgentBaselineAssignmentContext {
  assignment: AgentBaselineAssignmentRecord;
  baseline: AgentBaselineRecord;
}

export interface AgentManagedBaselineEvaluationCandidate {
  controlTenantId: string;
  assignmentId: string;
  lastEvaluatedAt?: number;
}

export interface AgentBaselineExceptionRecord {
  id: string;
  assignmentId: string;
  fields: string[];
  reason: string;
  approvedBy: string;
  approvedAt: number;
  expiresAt: number;
  revokedAt?: number;
}

interface TemplateMetadata {
  template_type: AgentConfigurationTemplateType;
  source_object_id: string;
  source_object_version: number;
}

interface TemplateCopyMetadata {
  target_object_id: string;
  target_object_version: number;
  target_object_status: 'inactive';
  bulk_plan_id: string;
  bulk_plan_version: number;
}

interface BaselineMetadata {
  mode: AgentBaselineMode;
  enforcement: AgentBaselineEnforcement;
}

interface StoredBaselineException {
  id: string;
  fields: string[];
  reason: string;
  approved_by: string;
  approved_at: number;
  expires_at: number;
  revoked_at: number | null;
}

function parseObject<T>(value: string): T {
  return JSON.parse(value) as T;
}

function parseBaselineMeta(metadataJson: string, originKind: string | null): BaselineMetadata {
  const parsed = parseObject<Partial<BaselineMetadata>>(metadataJson);
  if (parsed.mode && parsed.enforcement) {
    return { mode: parsed.mode, enforcement: parsed.enforcement };
  }
  const [mode, enforcement] = (originKind ?? '').split(':') as [
    AgentBaselineMode,
    AgentBaselineEnforcement,
  ];
  return { mode, enforcement };
}

export class AgentBaselineRepository {
  constructor(
    private readonly adapter: DatabaseAdapter,
    private readonly auditWriter?: AdminAgentAuditWriter
  ) {}

  async publishTemplate(input: {
    id: string;
    version: number;
    sourceTenantId: string;
    templateType: AgentConfigurationTemplateType;
    sourceObjectId: string;
    sourceObjectVersion: number;
    definition: JsonObject;
    definitionDigest: string;
    publishedBy: string;
    publishedAt: number;
    audit: AdminAgentAuditWrite;
  }): Promise<void> {
    const name =
      typeof input.definition.name === 'string' && input.definition.name.length > 0
        ? input.definition.name
        : input.id;
    const metadata: TemplateMetadata = {
      template_type: input.templateType,
      source_object_id: input.sourceObjectId,
      source_object_version: input.sourceObjectVersion,
    };
    await this.adapter.batch([
      {
        sql: `INSERT INTO agent_policy_definitions (
          id, version, policy_kind, tenant_id, name, origin_kind, status,
          definition_digest, definition_json, metadata_json, created_by, created_at, updated_at
        ) VALUES (?, ?, 'template', ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        params: [
          input.id,
          input.version,
          input.sourceTenantId,
          name,
          input.templateType,
          input.definitionDigest,
          JSON.stringify(input.definition),
          JSON.stringify(metadata),
          input.publishedBy,
          input.publishedAt,
          input.publishedAt,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit)),
    ]);
  }

  async listTemplates(sourceTenantId: string): Promise<AgentConfigurationTemplateRecord[]> {
    const rows = await this.adapter.query<{
      id: string;
      version: number;
      tenant_id: string;
      origin_kind: AgentConfigurationTemplateType | null;
      definition_json: string;
      definition_digest: string;
      metadata_json: string;
      status: 'active' | 'retired';
      created_by: string;
      created_at: number;
    }>(
      `SELECT * FROM agent_policy_definitions
       WHERE policy_kind = 'template' AND tenant_id = ? ORDER BY created_at DESC, id, version DESC`,
      [sourceTenantId]
    );
    return rows.map((row) => {
      const meta = parseObject<TemplateMetadata>(row.metadata_json);
      return {
        id: row.id,
        version: row.version,
        sourceTenantId: row.tenant_id,
        templateType: meta.template_type ?? row.origin_kind!,
        sourceObjectId: meta.source_object_id,
        sourceObjectVersion: meta.source_object_version,
        definition: parseObject<JsonObject>(row.definition_json),
        definitionDigest: row.definition_digest,
        status: row.status,
        publishedBy: row.created_by,
        publishedAt: row.created_at,
      };
    });
  }

  async getTemplate(id: string, version: number): Promise<AgentConfigurationTemplateRecord | null> {
    const row = await this.adapter.queryOne<{
      id: string;
      version: number;
      tenant_id: string;
      origin_kind: AgentConfigurationTemplateType | null;
      definition_json: string;
      definition_digest: string;
      metadata_json: string;
      status: 'active' | 'retired';
      created_by: string;
      created_at: number;
    }>(
      "SELECT * FROM agent_policy_definitions WHERE policy_kind = 'template' AND id = ? AND version = ?",
      [id, version]
    );
    if (!row) return null;
    const meta = parseObject<TemplateMetadata>(row.metadata_json);
    return {
      id: row.id,
      version: row.version,
      sourceTenantId: row.tenant_id,
      templateType: meta.template_type ?? row.origin_kind!,
      sourceObjectId: meta.source_object_id,
      sourceObjectVersion: meta.source_object_version,
      definition: parseObject<JsonObject>(row.definition_json),
      definitionDigest: row.definition_digest,
      status: row.status,
      publishedBy: row.created_by,
      publishedAt: row.created_at,
    };
  }

  async copyTemplate(input: {
    id: string;
    templateId: string;
    templateVersion: number;
    targetTenantId: string;
    targetObjectId: string;
    bulkPlanId: string;
    bulkPlanVersion: number;
    copiedBy: string;
    copiedAt: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const template = await this.getTemplate(input.templateId, input.templateVersion);
    if (!template || template.status !== 'active') return false;
    const name = typeof template.definition.name === 'string' ? template.definition.name : '';
    if (!name) return false;
    const description =
      typeof template.definition.description === 'string' ? template.definition.description : null;
    const copyMetadata: TemplateCopyMetadata = {
      target_object_id: input.targetObjectId,
      target_object_version: 1,
      target_object_status: 'inactive',
      bulk_plan_id: input.bulkPlanId,
      bulk_plan_version: input.bulkPlanVersion,
    };
    const objectStatements: PreparedStatement[] =
      template.templateType === 'task_set'
        ? [
            {
              sql: `INSERT INTO agent_policy_definitions (
                id, version, policy_kind, tenant_id, name, description, origin_kind,
                status, current_version, source_template_id, source_template_version,
                created_by, created_at, updated_at
              ) SELECT ?, 1, 'task_set', ?, ?, ?, 'template_copy', 'archived', 1, ?, ?, ?, ?, ?
                WHERE EXISTS (SELECT 1 FROM agent_policy_definitions
                  WHERE policy_kind = 'template' AND id = ? AND version = ? AND status = 'active')
                  AND EXISTS (SELECT 1 FROM agent_execution_plans p
                    JOIN agent_bulk_tenant_executions e
                      ON e.bulk_plan_id = p.id AND e.bulk_plan_version = p.version
                    WHERE p.plan_kind = 'bulk' AND p.id = ? AND p.version = ?
                      AND p.status = 'completed'
                      AND e.target_tenant_id = ? AND e.status = 'succeeded')`,
              params: [
                input.targetObjectId,
                input.targetTenantId,
                name,
                description,
                input.templateId,
                input.templateVersion,
                input.copiedBy,
                input.copiedAt,
                input.copiedAt,
                input.templateId,
                input.templateVersion,
                input.bulkPlanId,
                input.bulkPlanVersion,
                input.targetTenantId,
              ],
            },
            {
              sql: `INSERT INTO agent_policy_versions (
                policy_kind, policy_id, version, tenant_id, definition_json,
                resolved_permissions_json, definition_digest, catalog_version, status,
                created_by, created_at
              ) SELECT 'task_set', ?, 1, ?, ?, ?, ?, ?, 'archived', ?, ?
                WHERE EXISTS (SELECT 1 FROM agent_policy_definitions
                  WHERE policy_kind = 'task_set' AND id = ? AND status = 'archived')`,
              params: [
                input.targetObjectId,
                input.targetTenantId,
                JSON.stringify(template.definition.tools ?? []),
                JSON.stringify(template.definition.permissions ?? []),
                template.definitionDigest,
                typeof template.definition.catalog_version === 'string'
                  ? template.definition.catalog_version
                  : 'unknown',
                input.copiedBy,
                input.copiedAt,
                input.targetObjectId,
              ],
            },
          ]
        : [
            {
              sql: `INSERT INTO agent_policy_definitions (
                id, version, policy_kind, tenant_id, name, description, origin_kind,
                status, current_version, source_template_id, source_template_version,
                created_by, created_at, updated_at
              ) SELECT ?, 1, 'scope_policy', ?, ?, ?, 'template_copy', 'archived', 1, ?, ?, ?, ?, ?
                WHERE EXISTS (SELECT 1 FROM agent_policy_definitions
                  WHERE policy_kind = 'template' AND id = ? AND version = ? AND status = 'active')
                  AND EXISTS (SELECT 1 FROM agent_execution_plans p
                    JOIN agent_bulk_tenant_executions e
                      ON e.bulk_plan_id = p.id AND e.bulk_plan_version = p.version
                    WHERE p.plan_kind = 'bulk' AND p.id = ? AND p.version = ?
                      AND p.status = 'completed'
                      AND e.target_tenant_id = ? AND e.status = 'succeeded')`,
              params: [
                input.targetObjectId,
                input.targetTenantId,
                name,
                description,
                input.templateId,
                input.templateVersion,
                input.copiedBy,
                input.copiedAt,
                input.copiedAt,
                input.templateId,
                input.templateVersion,
                input.bulkPlanId,
                input.bulkPlanVersion,
                input.targetTenantId,
              ],
            },
            {
              sql: `INSERT INTO agent_policy_versions (
                policy_kind, policy_id, version, tenant_id, definition_json,
                definition_digest, catalog_version, status, created_by, created_at
              ) SELECT 'scope_policy', ?, 1, ?, ?, ?, ?, 'archived', ?, ?
                WHERE EXISTS (SELECT 1 FROM agent_policy_definitions
                  WHERE policy_kind = 'scope_policy' AND id = ? AND status = 'archived')`,
              params: [
                input.targetObjectId,
                input.targetTenantId,
                JSON.stringify(template.definition.definition ?? {}),
                template.definitionDigest,
                typeof template.definition.selector_catalog_version === 'string'
                  ? template.definition.selector_catalog_version
                  : 'unknown',
                input.copiedBy,
                input.copiedAt,
                input.targetObjectId,
              ],
            },
          ];
    const results = await this.adapter.batch([
      ...objectStatements,
      {
        sql: `INSERT INTO agent_policy_definitions (
          id, version, policy_kind, tenant_id, name, status,
          source_template_id, source_template_version, metadata_json,
          created_by, created_at, updated_at
        ) SELECT ?, 1, 'template_copy', ?, ?, 'inactive', t.id, t.version, ?, ?, ?, ?
          FROM agent_policy_definitions t JOIN agent_execution_plans p
            ON p.plan_kind = 'bulk' AND p.id = ? AND p.version = ? AND p.status = 'completed'
         WHERE t.policy_kind = 'template' AND t.id = ? AND t.version = ? AND t.status = 'active'
           AND EXISTS (SELECT 1 FROM agent_bulk_tenant_executions e
             WHERE e.bulk_plan_id = p.id AND e.bulk_plan_version = p.version
               AND e.target_tenant_id = ? AND e.status = 'succeeded')`,
        params: [
          input.id,
          input.targetTenantId,
          name,
          JSON.stringify(copyMetadata),
          input.copiedBy,
          input.copiedAt,
          input.copiedAt,
          input.bulkPlanId,
          input.bulkPlanVersion,
          input.templateId,
          input.templateVersion,
          input.targetTenantId,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_policy_definitions',
        where:
          "policy_kind = 'template_copy' AND id = ? AND source_template_id = ? AND source_template_version = ?",
        params: [input.id, input.templateId, input.templateVersion],
      })),
    ]);
    return (
      objectStatements.every((_, index) => results[index]?.rowsAffected === 1) &&
      results[objectStatements.length]?.rowsAffected === 1
    );
  }

  async listTemplateCopies(
    templateId: string,
    templateVersion: number
  ): Promise<AgentTemplateCopyRecord[]> {
    const rows = await this.adapter.query<{
      id: string;
      tenant_id: string;
      source_template_id: string;
      source_template_version: number;
      metadata_json: string;
      created_by: string;
      created_at: number;
    }>(
      `SELECT * FROM agent_policy_definitions
       WHERE policy_kind = 'template_copy' AND source_template_id = ? AND source_template_version = ?
       ORDER BY tenant_id`,
      [templateId, templateVersion]
    );
    return rows.map((row) => {
      const meta = parseObject<TemplateCopyMetadata>(row.metadata_json);
      return {
        id: row.id,
        templateId: row.source_template_id,
        templateVersion: row.source_template_version,
        targetTenantId: row.tenant_id,
        targetObjectId: meta.target_object_id,
        targetObjectVersion: meta.target_object_version,
        targetObjectStatus: meta.target_object_status,
        bulkPlanId: meta.bulk_plan_id,
        bulkPlanVersion: meta.bulk_plan_version,
        copiedBy: row.created_by,
        copiedAt: row.created_at,
      };
    });
  }

  async createBaseline(input: {
    id: string;
    version: number;
    controlTenantId: string;
    name: string;
    mode: AgentBaselineMode;
    enforcement: AgentBaselineEnforcement;
    definition: AgentBaselineDefinition;
    definitionDigest: string;
    createdBy: string;
    createdAt: number;
    audit: AdminAgentAuditWrite;
  }): Promise<void> {
    const metadata: BaselineMetadata = {
      mode: input.mode,
      enforcement: input.enforcement,
    };
    await this.adapter.batch([
      {
        sql: `INSERT INTO agent_policy_definitions (
          id, version, policy_kind, tenant_id, name, origin_kind, status,
          definition_digest, definition_json, metadata_json, created_by, created_at, updated_at
        ) VALUES (?, ?, 'baseline', ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
        params: [
          input.id,
          input.version,
          input.controlTenantId,
          input.name,
          `${input.mode}:${input.enforcement}`,
          input.definitionDigest,
          JSON.stringify(input.definition),
          JSON.stringify(metadata),
          input.createdBy,
          input.createdAt,
          input.createdAt,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit)),
    ]);
  }

  async listBaselines(controlTenantId: string): Promise<AgentBaselineRecord[]> {
    const rows = await this.adapter.query<{
      id: string;
      version: number;
      tenant_id: string;
      name: string;
      origin_kind: string | null;
      definition_json: string;
      definition_digest: string;
      metadata_json: string;
      status: 'active' | 'archived';
      created_by: string;
      created_at: number;
    }>(
      `SELECT * FROM agent_policy_definitions WHERE policy_kind = 'baseline' AND tenant_id = ?
       ORDER BY created_at DESC, id, version DESC`,
      [controlTenantId]
    );
    return rows.map((row) => {
      const meta = parseBaselineMeta(row.metadata_json, row.origin_kind);
      return {
        id: row.id,
        version: row.version,
        controlTenantId: row.tenant_id,
        name: row.name,
        mode: meta.mode,
        enforcement: meta.enforcement,
        definition: parseObject<AgentBaselineDefinition>(row.definition_json),
        definitionDigest: row.definition_digest,
        status: row.status,
        createdBy: row.created_by,
        createdAt: row.created_at,
      };
    });
  }

  async getBaseline(
    controlTenantId: string,
    id: string,
    version: number
  ): Promise<AgentBaselineRecord | null> {
    const rows = await this.listBaselines(controlTenantId);
    return rows.find((item) => item.id === id && item.version === version) ?? null;
  }

  async assignBaseline(input: {
    id: string;
    controlTenantId: string;
    baselineId: string;
    baselineVersion: number;
    tenantId: string;
    sourceBulkPlanId: string;
    sourceBulkPlanVersion: number;
    assignedBy: string;
    assignedAt: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const results = await this.adapter.batch([
      {
        sql: `INSERT INTO agent_baseline_assignments (
          id, record_kind, baseline_id, baseline_version, tenant_id, source_bulk_plan_id,
          source_bulk_plan_version, assigned_by, assigned_at, drift_status,
          created_at, updated_at
        ) SELECT ?, 'baseline_assignment', b.id, b.version, ?, p.id, p.version, ?, ?, 'unknown', ?, ?
          FROM agent_policy_definitions b JOIN agent_execution_plans p
            ON p.plan_kind = 'bulk' AND p.id = ? AND p.version = ? AND p.tenant_id = b.tenant_id
         WHERE b.policy_kind = 'baseline' AND b.tenant_id = ? AND b.id = ? AND b.version = ?
           AND b.status = 'active' AND p.status = 'completed'
           AND EXISTS (SELECT 1 FROM agent_bulk_tenant_executions e
             WHERE e.bulk_plan_id = p.id AND e.bulk_plan_version = p.version
               AND e.target_tenant_id = ? AND e.status = 'succeeded')`,
        params: [
          input.id,
          input.tenantId,
          input.assignedBy,
          input.assignedAt,
          input.assignedAt,
          input.assignedAt,
          input.sourceBulkPlanId,
          input.sourceBulkPlanVersion,
          input.controlTenantId,
          input.baselineId,
          input.baselineVersion,
          input.tenantId,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_baseline_assignments',
        where:
          "record_kind = 'baseline_assignment' AND id = ? AND baseline_id = ? AND baseline_version = ?",
        params: [input.id, input.baselineId, input.baselineVersion],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async listAssignments(
    controlTenantId: string,
    baselineId: string,
    baselineVersion: number
  ): Promise<AgentBaselineAssignmentRecord[]> {
    const rows = await this.adapter.query<{
      id: string;
      baseline_id: string;
      baseline_version: number;
      tenant_id: string;
      source_bulk_plan_id: string;
      source_bulk_plan_version: number;
      assigned_by: string;
      assigned_at: number;
      last_evaluated_at: number | null;
      drift_status: AgentBaselineDriftStatus | null;
      drift_digest: string | null;
      remediation_bulk_plan_id: string | null;
      remediation_bulk_plan_version: number | null;
      remediation_drift_digest: string | null;
      remediation_requested_at: number | null;
    }>(
      `SELECT a.* FROM agent_baseline_assignments a JOIN agent_policy_definitions b
        ON b.policy_kind = 'baseline' AND b.id = a.baseline_id AND b.version = a.baseline_version
       WHERE a.record_kind = 'baseline_assignment' AND b.tenant_id = ?
         AND a.baseline_id = ? AND a.baseline_version = ?
       ORDER BY a.tenant_id`,
      [controlTenantId, baselineId, baselineVersion]
    );
    return rows.map((row) => ({
      id: row.id,
      baselineId: row.baseline_id,
      baselineVersion: row.baseline_version,
      tenantId: row.tenant_id,
      sourceBulkPlanId: row.source_bulk_plan_id,
      sourceBulkPlanVersion: row.source_bulk_plan_version,
      assignedBy: row.assigned_by,
      assignedAt: row.assigned_at,
      lastEvaluatedAt: row.last_evaluated_at ?? undefined,
      driftStatus: row.drift_status ?? undefined,
      driftDigest: row.drift_digest ?? undefined,
      remediationBulkPlanId: row.remediation_bulk_plan_id ?? undefined,
      remediationBulkPlanVersion: row.remediation_bulk_plan_version ?? undefined,
      remediationDriftDigest: row.remediation_drift_digest ?? undefined,
      remediationRequestedAt: row.remediation_requested_at ?? undefined,
    }));
  }

  async getAssignmentContext(
    controlTenantId: string,
    assignmentId: string
  ): Promise<AgentBaselineAssignmentContext | null> {
    const row = await this.adapter.queryOne<{
      assignment_id: string;
      baseline_id: string;
      baseline_version: number;
      tenant_id: string;
      source_bulk_plan_id: string;
      source_bulk_plan_version: number;
      assigned_by: string;
      assigned_at: number;
      last_evaluated_at: number | null;
      drift_status: AgentBaselineDriftStatus | null;
      drift_digest: string | null;
      remediation_bulk_plan_id: string | null;
      remediation_bulk_plan_version: number | null;
      remediation_drift_digest: string | null;
      remediation_requested_at: number | null;
      control_tenant_id: string;
      baseline_name: string;
      baseline_origin_kind: string | null;
      baseline_metadata_json: string;
      definition_json: string;
      definition_digest: string;
      baseline_status: 'active' | 'archived';
      baseline_created_by: string;
      baseline_created_at: number;
    }>(
      `SELECT a.id AS assignment_id, a.*, b.tenant_id AS control_tenant_id,
          b.name AS baseline_name, b.origin_kind AS baseline_origin_kind,
          b.metadata_json AS baseline_metadata_json, b.definition_json,
          b.definition_digest, b.status AS baseline_status,
          b.created_by AS baseline_created_by, b.created_at AS baseline_created_at
       FROM agent_baseline_assignments a JOIN agent_policy_definitions b
         ON b.policy_kind = 'baseline' AND b.id = a.baseline_id AND b.version = a.baseline_version
       WHERE a.record_kind = 'baseline_assignment' AND b.tenant_id = ? AND a.id = ?`,
      [controlTenantId, assignmentId]
    );
    if (!row) return null;
    const meta = parseBaselineMeta(row.baseline_metadata_json, row.baseline_origin_kind);
    return {
      assignment: {
        id: row.assignment_id,
        baselineId: row.baseline_id,
        baselineVersion: row.baseline_version,
        tenantId: row.tenant_id,
        sourceBulkPlanId: row.source_bulk_plan_id,
        sourceBulkPlanVersion: row.source_bulk_plan_version,
        assignedBy: row.assigned_by,
        assignedAt: row.assigned_at,
        lastEvaluatedAt: row.last_evaluated_at ?? undefined,
        driftStatus: row.drift_status ?? undefined,
        driftDigest: row.drift_digest ?? undefined,
        remediationBulkPlanId: row.remediation_bulk_plan_id ?? undefined,
        remediationBulkPlanVersion: row.remediation_bulk_plan_version ?? undefined,
        remediationDriftDigest: row.remediation_drift_digest ?? undefined,
        remediationRequestedAt: row.remediation_requested_at ?? undefined,
      },
      baseline: {
        id: row.baseline_id,
        version: row.baseline_version,
        controlTenantId: row.control_tenant_id,
        name: row.baseline_name,
        mode: meta.mode,
        enforcement: meta.enforcement,
        definition: parseObject<AgentBaselineDefinition>(row.definition_json),
        definitionDigest: row.definition_digest,
        status: row.baseline_status,
        createdBy: row.baseline_created_by,
        createdAt: row.baseline_created_at,
      },
    };
  }

  async evaluateAssignment(input: {
    controlTenantId: string;
    assignmentId: string;
    status: AgentBaselineDriftStatus;
    currentDigest: string;
    evaluatedAt: number;
    audit: AdminAgentAuditWrite;
  }): Promise<AgentBaselineDriftStatus | null> {
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_baseline_assignments SET last_evaluated_at = ?,
          drift_status = ?, drift_digest = ?, last_transition_id = ?, updated_at = ?
         WHERE record_kind = 'baseline_assignment' AND id = ?
          AND EXISTS (SELECT 1 FROM agent_policy_definitions b
            WHERE b.policy_kind = 'baseline'
              AND b.id = agent_baseline_assignments.baseline_id
              AND b.version = agent_baseline_assignments.baseline_version
              AND b.tenant_id = ?)`,
        params: [
          input.evaluatedAt,
          input.status,
          input.currentDigest,
          input.audit.id,
          input.evaluatedAt,
          input.assignmentId,
          input.controlTenantId,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_baseline_assignments',
        where: "record_kind = 'baseline_assignment' AND id = ? AND last_transition_id = ?",
        params: [input.assignmentId, input.audit.id],
      })),
    ]);
    return results[0]?.rowsAffected === 1 ? input.status : null;
  }

  async listManagedEvaluationCandidates(input: {
    now: number;
    minimumIntervalMs: number;
    limit?: number;
  }): Promise<AgentManagedBaselineEvaluationCandidate[]> {
    const rows = await this.adapter.query<{
      control_tenant_id: string;
      assignment_id: string;
      last_evaluated_at: number | null;
    }>(
      `SELECT b.tenant_id AS control_tenant_id, a.id AS assignment_id, a.last_evaluated_at
       FROM agent_baseline_assignments a JOIN agent_policy_definitions b
         ON b.policy_kind = 'baseline' AND b.id = a.baseline_id AND b.version = a.baseline_version
       WHERE a.record_kind = 'baseline_assignment' AND b.status = 'active'
         AND b.origin_kind IN ('managed:report_only', 'managed:standard_auto_remediation')
         AND (a.last_evaluated_at IS NULL OR a.last_evaluated_at <= ?)
       ORDER BY COALESCE(a.last_evaluated_at, 0), a.id LIMIT ?`,
      [
        input.now - Math.max(60_000, input.minimumIntervalMs),
        Math.min(Math.max(input.limit ?? 25, 1), 100),
      ]
    );
    return rows.map((row) => ({
      controlTenantId: row.control_tenant_id,
      assignmentId: row.assignment_id,
      lastEvaluatedAt: row.last_evaluated_at ?? undefined,
    }));
  }

  async evaluateManagedAssignment(input: {
    controlTenantId: string;
    assignmentId: string;
    expectedLastEvaluatedAt?: number;
    status: AgentBaselineDriftStatus;
    currentDigest: string;
    evaluatedAt: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const expected = input.expectedLastEvaluatedAt;
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_baseline_assignments SET last_evaluated_at = ?,
          drift_status = ?, drift_digest = ?, last_transition_id = ?, updated_at = ?
         WHERE record_kind = 'baseline_assignment' AND id = ?
          AND ${expected === undefined ? 'last_evaluated_at IS NULL' : 'last_evaluated_at = ?'}
          AND EXISTS (SELECT 1 FROM agent_policy_definitions b
            WHERE b.policy_kind = 'baseline'
              AND b.id = agent_baseline_assignments.baseline_id
              AND b.version = agent_baseline_assignments.baseline_version
              AND b.tenant_id = ? AND b.status = 'active'
              AND b.origin_kind IN ('managed:report_only', 'managed:standard_auto_remediation'))`,
        params: [
          input.evaluatedAt,
          input.status,
          input.currentDigest,
          input.audit.id,
          input.evaluatedAt,
          input.assignmentId,
          ...(expected === undefined ? [] : [expected]),
          input.controlTenantId,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_baseline_assignments',
        where: "record_kind = 'baseline_assignment' AND id = ? AND last_transition_id = ?",
        params: [input.assignmentId, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async reserveAutoRemediation(input: {
    controlTenantId: string;
    assignmentId: string;
    driftDigest: string;
    bulkPlanId: string;
    bulkPlanVersion: number;
    requestedAt: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_baseline_assignments SET
          remediation_bulk_plan_id = ?, remediation_bulk_plan_version = ?,
          remediation_drift_digest = ?, remediation_requested_at = ?,
          last_transition_id = ?, updated_at = ?
         WHERE record_kind = 'baseline_assignment' AND id = ?
           AND drift_status = 'drifted' AND drift_digest = ?
           AND (remediation_bulk_plan_id IS NULL OR (
             remediation_drift_digest <> ? AND EXISTS (
               SELECT 1 FROM agent_execution_plans previous
                WHERE previous.plan_kind = 'bulk'
                  AND previous.id = remediation_bulk_plan_id
                  AND previous.version = remediation_bulk_plan_version
                  AND previous.status = 'completed'
             )
           ))
           AND EXISTS (SELECT 1 FROM agent_policy_definitions b
             WHERE b.policy_kind = 'baseline'
               AND b.id = agent_baseline_assignments.baseline_id
               AND b.version = agent_baseline_assignments.baseline_version
               AND b.tenant_id = ? AND b.status = 'active'
               AND b.origin_kind = 'managed:standard_auto_remediation')`,
        params: [
          input.bulkPlanId,
          input.bulkPlanVersion,
          input.driftDigest,
          input.requestedAt,
          input.audit.id,
          input.requestedAt,
          input.assignmentId,
          input.driftDigest,
          input.driftDigest,
          input.controlTenantId,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_baseline_assignments',
        where: "record_kind = 'baseline_assignment' AND id = ? AND last_transition_id = ?",
        params: [input.assignmentId, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async listPendingAutoRemediations(
    limit = 25
  ): Promise<Array<{ controlTenantId: string; assignmentId: string }>> {
    return this.adapter.query<{ controlTenantId: string; assignmentId: string }>(
      `SELECT b.tenant_id AS controlTenantId, a.id AS assignmentId
       FROM agent_baseline_assignments a JOIN agent_policy_definitions b
         ON b.policy_kind = 'baseline' AND b.id = a.baseline_id AND b.version = a.baseline_version
       LEFT JOIN agent_execution_plans p
         ON p.plan_kind = 'bulk' AND p.id = a.remediation_bulk_plan_id
        AND p.version = a.remediation_bulk_plan_version
        AND p.tenant_id = b.tenant_id
        WHERE a.record_kind = 'baseline_assignment' AND b.status = 'active'
         AND b.origin_kind = 'managed:standard_auto_remediation'
         AND a.remediation_drift_digest IS NOT NULL
         AND a.remediation_bulk_plan_id IS NOT NULL
         AND (p.id IS NULL OR p.status IN ('draft', 'ready'))
       ORDER BY a.remediation_requested_at, a.id LIMIT ?`,
      [Math.min(Math.max(limit, 1), 100)]
    );
  }

  async createException(input: {
    id: string;
    controlTenantId: string;
    assignmentId: string;
    fields: readonly string[];
    reason: string;
    approvedBy: string;
    approvedAt: number;
    expiresAt: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const current = await this.adapter.queryOne<{ exceptions_json: string }>(
      `SELECT a.exceptions_json FROM agent_baseline_assignments a
       JOIN agent_policy_definitions b
         ON b.policy_kind = 'baseline' AND b.id = a.baseline_id AND b.version = a.baseline_version
       WHERE a.record_kind = 'baseline_assignment' AND a.id = ? AND b.tenant_id = ?
         AND b.origin_kind IN ('managed:report_only', 'managed:standard_auto_remediation')`,
      [input.assignmentId, input.controlTenantId]
    );
    if (!current) return false;
    const existing = parseObject<StoredBaselineException[]>(current.exceptions_json);
    if (existing.some((item) => item.id === input.id)) {
      throw new Error('UNIQUE constraint failed: agent_baseline_assignments.exceptions_json.id');
    }
    const nextExceptionsJson = JSON.stringify([
      ...existing,
      {
        id: input.id,
        fields: [...input.fields],
        reason: input.reason,
        approved_by: input.approvedBy,
        approved_at: input.approvedAt,
        expires_at: input.expiresAt,
        revoked_at: null,
      },
    ]);
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_baseline_assignments SET exceptions_json = ?,
          last_transition_id = ?, updated_at = ?
         WHERE record_kind = 'baseline_assignment' AND id = ? AND exceptions_json = ?
           AND EXISTS (SELECT 1 FROM agent_policy_definitions b
             WHERE b.policy_kind = 'baseline'
               AND b.id = agent_baseline_assignments.baseline_id
               AND b.version = agent_baseline_assignments.baseline_version
               AND b.tenant_id = ?
               AND b.origin_kind IN ('managed:report_only', 'managed:standard_auto_remediation'))
           AND (remediation_bulk_plan_id IS NULL OR EXISTS (
             SELECT 1 FROM agent_execution_plans p
              WHERE p.plan_kind = 'bulk'
                AND p.id = agent_baseline_assignments.remediation_bulk_plan_id
                AND p.version = agent_baseline_assignments.remediation_bulk_plan_version
                AND p.status = 'completed'
           ))`,
        params: [
          nextExceptionsJson,
          input.audit.id,
          input.approvedAt,
          input.assignmentId,
          current.exceptions_json,
          input.controlTenantId,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_baseline_assignments',
        where: "record_kind = 'baseline_assignment' AND id = ? AND last_transition_id = ?",
        params: [input.assignmentId, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async listExceptions(
    controlTenantId: string,
    assignmentId: string,
    now: number
  ): Promise<AgentBaselineExceptionRecord[]> {
    const rows = await this.adapter.query<{
      assignment_id: string;
      exceptions_json?: string;
    }>(
      `SELECT a.id AS assignment_id, a.exceptions_json
       FROM agent_baseline_assignments a
       JOIN agent_policy_definitions b
         ON b.policy_kind = 'baseline' AND b.id = a.baseline_id AND b.version = a.baseline_version
       WHERE a.record_kind = 'baseline_assignment' AND b.tenant_id = ? AND a.id = ?`,
      [controlTenantId, assignmentId]
    );
    const row = rows[0];
    if (!row) return [];
    const items = parseObject<StoredBaselineException[]>(row.exceptions_json ?? '[]');
    return items
      .filter((item) => item.revoked_at === null && item.expires_at > now)
      .sort((a, b) => b.approved_at - a.approved_at)
      .map((item) => ({
        id: item.id,
        assignmentId: row.assignment_id,
        fields: item.fields,
        reason: item.reason,
        approvedBy: item.approved_by,
        approvedAt: item.approved_at,
        expiresAt: item.expires_at,
        revokedAt: item.revoked_at ?? undefined,
      }));
  }
}
