import type { DatabaseAdapter, PreparedStatement } from '@authrim/ar-lib-core/db/adapter';
import {
  prepareAdminAgentAuditStatements,
  type AdminAgentAuditWrite,
  type AdminAgentAuditWriter,
} from '../audit';
import type {
  AgentConfigurationPlanDefinition,
  AgentScopePolicyDefinition,
  ResolvedAgentTaskSetVersion,
} from '../configuration';
import type { AgentPlanStage, AgentPlanStatus } from '../plans';
import type { AgentRiskLevel, JsonObject } from '../types';

export interface AgentTaskSetRecord {
  id: string;
  tenantId: string;
  name: string;
  description?: string;
  kind: 'builtin' | 'custom' | 'template_copy';
  managementMode: 'managed' | 'system_managed';
  status: 'active' | 'archived';
  currentVersion: number;
  version: ResolvedAgentTaskSetVersion;
  createdAt: number;
  updatedAt: number;
}

export interface AgentScopePolicyRecord {
  id: string;
  tenantId: string;
  name: string;
  description?: string;
  kind: 'builtin' | 'custom' | 'template_copy';
  managementMode: 'managed' | 'system_managed';
  status: 'active' | 'archived';
  currentVersion: number;
  definition: AgentScopePolicyDefinition;
  definitionDigest: string;
  selectorCatalogVersion: string;
  createdAt: number;
  updatedAt: number;
}

export interface AgentConfigurationPlanRecord {
  id: string;
  version: number;
  tenantId: string;
  grantId: string;
  grantGeneration: number;
  consentVersion: number;
  actorSub: string;
  clientId: string;
  definition?: AgentConfigurationPlanDefinition;
  definitionDigest: string;
  snapshot?: JsonObject;
  diff?: JsonObject;
  validation?: JsonObject;
  result?: JsonObject;
  status: AgentPlanStatus;
  stage: AgentPlanStage;
  appliedStepCount: number;
  failedStepId?: string;
  failureKind?: string;
  confirmationId?: string;
  expiresAt: number;
  cancelledAt?: number;
  cancelledBy?: string;
  cancelReason?: string;
  payloadPurgeAt: number;
  payloadPurgedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface AgentPlanConfirmationRecord {
  id: string;
  tenantId: string;
  planId: string;
  planVersion: number;
  planDigest: string;
  grantId: string;
  actorSub: string;
  confirmedBy?: string;
  status: 'pending' | 'confirmed' | 'consumed' | 'denied';
  expiresAt: number;
}

export interface CreateAgentTaskSetInput {
  id: string;
  tenantId: string;
  name: string;
  description?: string;
  kind: AgentTaskSetRecord['kind'];
  resolved: ResolvedAgentTaskSetVersion;
  createdBy: string;
  now: number;
  audit: AdminAgentAuditWrite;
}

export interface CreateAgentScopePolicyInput {
  id: string;
  tenantId: string;
  name: string;
  description?: string;
  kind: AgentScopePolicyRecord['kind'];
  definition: AgentScopePolicyDefinition;
  definitionDigest: string;
  selectorCatalogVersion: string;
  createdBy: string;
  now: number;
  audit: AdminAgentAuditWrite;
}

export interface AgentSecretRefRecord {
  id: string;
  tenantId: string;
  resourceType: string;
  resourceId?: string;
  purpose: string;
  status: 'active' | 'revoked' | 'expired';
  createdBy: string;
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  revokedBy?: string;
}

export interface ResolvedAgentSecretRef extends AgentSecretRefRecord {
  providerKey: string;
}

export interface CreateAgentConfigurationPlanInput {
  id: string;
  version: number;
  tenantId: string;
  grantId: string;
  grantGeneration: number;
  consentVersion: number;
  actorSub: string;
  clientId: string;
  definition: AgentConfigurationPlanDefinition;
  definitionDigest: string;
  risks: readonly AgentRiskLevel[];
  expiresAt: number;
  payloadPurgeAt: number;
  now: number;
  audit: AdminAgentAuditWrite;
}

interface TaskSetRow {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  origin_kind: AgentTaskSetRecord['kind'] | null;
  management_mode: AgentTaskSetRecord['managementMode'];
  status: AgentTaskSetRecord['status'];
  current_version: number;
  definition_json: string;
  resolved_permissions_json: string | null;
  definition_digest: string;
  catalog_version: string;
  created_at: number;
  updated_at: number;
}

interface ScopePolicyRow {
  id: string;
  tenant_id: string;
  name: string;
  description: string | null;
  origin_kind: AgentScopePolicyRecord['kind'] | null;
  management_mode: AgentScopePolicyRecord['managementMode'];
  status: AgentScopePolicyRecord['status'];
  current_version: number;
  definition_json: string;
  definition_digest: string;
  catalog_version: string;
  created_at: number;
  updated_at: number;
}

interface PlanRow {
  id: string;
  version: number;
  tenant_id: string;
  grant_id: string;
  grant_generation: number;
  consent_version: number;
  actor_sub: string;
  client_id: string;
  definition_json: string | null;
  execution_result_json: string | null;
  confirmation_json: string | null;
  metadata_json: string;
  definition_digest: string;
  status: AgentPlanStatus;
  stage: AgentPlanStage;
  applied_step_count: number;
  expires_at: number;
  cancelled_at: number | null;
  cancelled_by: string | null;
  cancel_reason: string | null;
  payload_purge_at: number;
  payload_purged_at: number | null;
  created_at: number;
  updated_at: number;
}

interface StoredPlanConfirmation {
  id: string;
  plan_digest: string;
  grant_id: string;
  actor_sub: string;
  confirmed_by: string | null;
  confirmed_at: number | null;
  consumed_at: number | null;
  status: AgentPlanConfirmationRecord['status'];
  created_at: number;
  expires_at: number;
  last_transition_id: string;
}

function assertJsonObject(parsed: unknown): JsonObject {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TypeError('Stored Agent configuration JSON is invalid');
  }
  return parsed as JsonObject;
}

function jsonObject(value: string | null | undefined): JsonObject | undefined {
  if (value === null || value === undefined) return undefined;
  return assertJsonObject(JSON.parse(value));
}

function nestedJsonObject(value: unknown): JsonObject | undefined {
  if (value === undefined || value === null) return undefined;
  return assertJsonObject(value);
}

function parseStoredConfirmation(value: string | null | undefined): StoredPlanConfirmation | null {
  const obj = jsonObject(value);
  if (!obj) return null;
  if (
    typeof obj.id !== 'string' ||
    typeof obj.plan_digest !== 'string' ||
    typeof obj.grant_id !== 'string' ||
    typeof obj.actor_sub !== 'string' ||
    (obj.confirmed_by !== null &&
      obj.confirmed_by !== undefined &&
      typeof obj.confirmed_by !== 'string') ||
    (obj.status !== 'pending' &&
      obj.status !== 'confirmed' &&
      obj.status !== 'consumed' &&
      obj.status !== 'denied') ||
    typeof obj.expires_at !== 'number'
  ) {
    throw new TypeError('Stored Agent configuration JSON is invalid');
  }
  return {
    id: obj.id,
    plan_digest: obj.plan_digest,
    grant_id: obj.grant_id,
    actor_sub: obj.actor_sub,
    confirmed_by: typeof obj.confirmed_by === 'string' ? obj.confirmed_by : null,
    confirmed_at: typeof obj.confirmed_at === 'number' ? obj.confirmed_at : null,
    consumed_at: typeof obj.consumed_at === 'number' ? obj.consumed_at : null,
    status: obj.status,
    created_at: typeof obj.created_at === 'number' ? obj.created_at : 0,
    expires_at: obj.expires_at,
    last_transition_id: typeof obj.last_transition_id === 'string' ? obj.last_transition_id : '',
  };
}

function taskSet(row: TaskSetRow): AgentTaskSetRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    description: row.description ?? undefined,
    kind: row.origin_kind ?? 'custom',
    managementMode: row.management_mode,
    status: row.status,
    currentVersion: row.current_version,
    version: {
      tools: JSON.parse(row.definition_json) as ResolvedAgentTaskSetVersion['tools'],
      permissions: JSON.parse(
        row.resolved_permissions_json ?? '[]'
      ) as ResolvedAgentTaskSetVersion['permissions'],
      digest: row.definition_digest,
      catalogVersion: row.catalog_version,
    },
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function scopePolicy(row: ScopePolicyRow): AgentScopePolicyRecord {
  return {
    id: row.id,
    tenantId: row.tenant_id,
    name: row.name,
    description: row.description ?? undefined,
    kind: row.origin_kind ?? 'custom',
    managementMode: row.management_mode,
    status: row.status,
    currentVersion: row.current_version,
    definition: JSON.parse(row.definition_json) as AgentScopePolicyDefinition,
    definitionDigest: row.definition_digest,
    selectorCatalogVersion: row.catalog_version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function plan(row: PlanRow): AgentConfigurationPlanRecord {
  const definition = jsonObject(row.definition_json);
  const executionResult = jsonObject(row.execution_result_json);
  const metadata = jsonObject(row.metadata_json ?? '{}');
  const confirmation = parseStoredConfirmation(row.confirmation_json);
  return {
    id: row.id,
    version: row.version,
    tenantId: row.tenant_id,
    grantId: row.grant_id,
    grantGeneration: row.grant_generation,
    consentVersion: row.consent_version,
    actorSub: row.actor_sub,
    clientId: row.client_id,
    definition: definition as unknown as AgentConfigurationPlanDefinition | undefined,
    definitionDigest: row.definition_digest,
    snapshot: nestedJsonObject(executionResult?.snapshot),
    diff: nestedJsonObject(executionResult?.diff),
    validation: nestedJsonObject(executionResult?.validation),
    result: nestedJsonObject(executionResult?.result),
    status: row.status,
    stage: row.stage,
    appliedStepCount: row.applied_step_count,
    failedStepId:
      typeof metadata?.failed_step_id === 'string' ? metadata.failed_step_id : undefined,
    failureKind: typeof metadata?.failure_kind === 'string' ? metadata.failure_kind : undefined,
    confirmationId: confirmation?.id,
    expiresAt: row.expires_at,
    cancelledAt: row.cancelled_at ?? undefined,
    cancelledBy: row.cancelled_by ?? undefined,
    cancelReason: row.cancel_reason ?? undefined,
    payloadPurgeAt: row.payload_purge_at,
    payloadPurgedAt: row.payload_purged_at ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

/** DB_ADMIN repository using the existing cross-platform DatabaseAdapter. */
export class AgentConfigurationRepository {
  constructor(
    private readonly adapter: DatabaseAdapter,
    private readonly auditWriter?: AdminAgentAuditWriter
  ) {}

  async writeAudit(audit: AdminAgentAuditWrite): Promise<void> {
    const statement = await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, audit);
    await this.adapter.batch(statement);
  }

  async isActiveTenant(tenantId: string): Promise<boolean> {
    const row = await this.adapter.queryOne<{ id: string }>(
      `SELECT id FROM tenants WHERE id = ? AND lifecycle_state = 'active' LIMIT 1`,
      [tenantId]
    );
    return row?.id === tenantId;
  }

  async createTaskSet(input: CreateAgentTaskSetInput): Promise<void> {
    await this.adapter.batch([
      {
        sql: `INSERT INTO agent_policy_definitions (
          id, version, policy_kind, tenant_id, name, description, origin_kind, status,
          current_version, created_by, last_transition_id, created_at, updated_at
        ) VALUES (?, 1, 'task_set', ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?)`,
        params: [
          input.id,
          input.tenantId,
          input.name,
          input.description ?? null,
          input.kind,
          input.createdBy,
          input.audit.id,
          input.now,
          input.now,
        ],
      },
      {
        sql: `INSERT INTO agent_policy_versions (
          policy_kind, policy_id, version, tenant_id, definition_json,
          resolved_permissions_json, definition_digest, catalog_version, status,
          created_by, created_at
        ) VALUES ('task_set', ?, 1, ?, ?, ?, ?, ?, 'active', ?, ?)`,
        params: [
          input.id,
          input.tenantId,
          JSON.stringify(input.resolved.tools),
          JSON.stringify(input.resolved.permissions),
          input.resolved.digest,
          input.resolved.catalogVersion,
          input.createdBy,
          input.now,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit)),
    ]);
  }

  async listTaskSets(
    tenantId: string,
    options: { includeSystemManaged?: boolean } = {}
  ): Promise<AgentTaskSetRecord[]> {
    const rows = await this.adapter.query<TaskSetRow>(
      `SELECT s.id, s.tenant_id, s.name, s.description, s.origin_kind, s.management_mode,
        s.status, s.current_version, v.definition_json, v.resolved_permissions_json,
        v.definition_digest, v.catalog_version, s.created_at, s.updated_at
       FROM agent_policy_definitions s JOIN agent_policy_versions v
        ON v.policy_kind = 'task_set' AND v.policy_id = s.id AND v.version = s.current_version
       WHERE s.policy_kind = 'task_set' AND s.version = 1 AND s.tenant_id = ?${options.includeSystemManaged ? '' : " AND s.management_mode = 'managed'"}
       ORDER BY s.name, s.id`,
      [tenantId]
    );
    return rows.map(taskSet);
  }

  async getTaskSet(tenantId: string, id: string): Promise<AgentTaskSetRecord | null> {
    const rows = await this.listTaskSets(tenantId, { includeSystemManaged: true });
    return rows.find((item) => item.id === id) ?? null;
  }

  async getTaskSetVersion(
    tenantId: string,
    id: string,
    version: number
  ): Promise<AgentTaskSetRecord | null> {
    const row = await this.adapter.queryOne<TaskSetRow>(
      `SELECT s.id, s.tenant_id, s.name, s.description, s.origin_kind, s.management_mode,
        s.status, s.current_version, v.definition_json, v.resolved_permissions_json,
        v.definition_digest, v.catalog_version, s.created_at, s.updated_at
       FROM agent_policy_definitions s JOIN agent_policy_versions v
        ON v.policy_kind = 'task_set' AND v.policy_id = s.id
       WHERE s.policy_kind = 'task_set' AND s.version = 1
         AND s.tenant_id = ? AND s.id = ? AND v.version = ? AND v.status = 'active'`,
      [tenantId, id, version]
    );
    return row ? { ...taskSet(row), currentVersion: version } : null;
  }

  async createScopePolicy(input: CreateAgentScopePolicyInput): Promise<void> {
    await this.adapter.batch([
      {
        sql: `INSERT INTO agent_policy_definitions (
          id, version, policy_kind, tenant_id, name, description, origin_kind, status,
          current_version, created_by, last_transition_id, created_at, updated_at
        ) VALUES (?, 1, 'scope_policy', ?, ?, ?, ?, 'active', 1, ?, ?, ?, ?)`,
        params: [
          input.id,
          input.tenantId,
          input.name,
          input.description ?? null,
          input.kind,
          input.createdBy,
          input.audit.id,
          input.now,
          input.now,
        ],
      },
      {
        sql: `INSERT INTO agent_policy_versions (
          policy_kind, policy_id, version, tenant_id, definition_json,
          definition_digest, catalog_version, status, created_by, created_at
        ) VALUES ('scope_policy', ?, 1, ?, ?, ?, ?, 'active', ?, ?)`,
        params: [
          input.id,
          input.tenantId,
          JSON.stringify(input.definition),
          input.definitionDigest,
          input.selectorCatalogVersion,
          input.createdBy,
          input.now,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit)),
    ]);
  }

  async listScopePolicies(
    tenantId: string,
    options: { includeSystemManaged?: boolean } = {}
  ): Promise<AgentScopePolicyRecord[]> {
    const rows = await this.adapter.query<ScopePolicyRow>(
      `SELECT p.id, p.tenant_id, p.name, p.description, p.origin_kind, p.management_mode,
        p.status, p.current_version, v.definition_json, v.definition_digest,
        v.catalog_version, p.created_at, p.updated_at
       FROM agent_policy_definitions p JOIN agent_policy_versions v
        ON v.policy_kind = 'scope_policy' AND v.policy_id = p.id AND v.version = p.current_version
       WHERE p.policy_kind = 'scope_policy' AND p.version = 1 AND p.tenant_id = ?${options.includeSystemManaged ? '' : " AND p.management_mode = 'managed'"}
       ORDER BY p.name, p.id`,
      [tenantId]
    );
    return rows.map(scopePolicy);
  }

  async createTaskSetVersion(input: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    resolved: ResolvedAgentTaskSetVersion;
    createdBy: string;
    now: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const version = input.expectedVersion + 1;
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_policy_definitions SET current_version = ?, last_transition_id = ?, updated_at = ?
         WHERE policy_kind = 'task_set' AND version = 1
           AND tenant_id = ? AND id = ? AND status = 'active' AND current_version = ?`,
        params: [
          version,
          input.audit.id,
          input.now,
          input.tenantId,
          input.id,
          input.expectedVersion,
        ],
      },
      {
        sql: `INSERT INTO agent_policy_versions (
          policy_kind, policy_id, version, tenant_id, definition_json,
          resolved_permissions_json, definition_digest, catalog_version, status,
          created_by, created_at
        ) SELECT 'task_set', id, ?, tenant_id, ?, ?, ?, ?, 'active', ?, ?
          FROM agent_policy_definitions
          WHERE policy_kind = 'task_set' AND version = 1
            AND tenant_id = ? AND id = ? AND last_transition_id = ?`,
        params: [
          version,
          JSON.stringify(input.resolved.tools),
          JSON.stringify(input.resolved.permissions),
          input.resolved.digest,
          input.resolved.catalogVersion,
          input.createdBy,
          input.now,
          input.tenantId,
          input.id,
          input.audit.id,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_policy_definitions',
        where:
          "policy_kind = 'task_set' AND version = 1 AND tenant_id = ? AND id = ? AND last_transition_id = ?",
        params: [input.tenantId, input.id, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async suspendTaskSetVersion(input: {
    tenantId: string;
    id: string;
    version: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_policy_versions SET status = 'suspended', last_transition_id = ?
         WHERE policy_kind = 'task_set' AND policy_id = ? AND version = ? AND status = 'active'
           AND EXISTS (SELECT 1 FROM agent_policy_definitions s
             WHERE s.policy_kind = 'task_set' AND s.version = 1
               AND s.id = agent_policy_versions.policy_id AND s.tenant_id = ?)`,
        params: [input.audit.id, input.id, input.version, input.tenantId],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: "agent_policy_versions v JOIN agent_policy_definitions s ON s.policy_kind = 'task_set' AND s.version = 1 AND s.id = v.policy_id",
        where:
          "v.policy_kind = 'task_set' AND s.tenant_id = ? AND v.policy_id = ? AND v.version = ? AND v.last_transition_id = ?",
        params: [input.tenantId, input.id, input.version, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async createScopePolicyVersion(input: {
    tenantId: string;
    id: string;
    expectedVersion: number;
    definition: AgentScopePolicyDefinition;
    definitionDigest: string;
    selectorCatalogVersion: string;
    createdBy: string;
    now: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const version = input.expectedVersion + 1;
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_policy_definitions SET current_version = ?, last_transition_id = ?, updated_at = ?
         WHERE policy_kind = 'scope_policy' AND version = 1
           AND tenant_id = ? AND id = ? AND status = 'active' AND current_version = ?`,
        params: [
          version,
          input.audit.id,
          input.now,
          input.tenantId,
          input.id,
          input.expectedVersion,
        ],
      },
      {
        sql: `INSERT INTO agent_policy_versions (
          policy_kind, policy_id, version, tenant_id, definition_json,
          definition_digest, catalog_version, status, created_by, created_at
        ) SELECT 'scope_policy', id, ?, tenant_id, ?, ?, ?, 'active', ?, ?
          FROM agent_policy_definitions
          WHERE policy_kind = 'scope_policy' AND version = 1
            AND tenant_id = ? AND id = ? AND last_transition_id = ?`,
        params: [
          version,
          JSON.stringify(input.definition),
          input.definitionDigest,
          input.selectorCatalogVersion,
          input.createdBy,
          input.now,
          input.tenantId,
          input.id,
          input.audit.id,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_policy_definitions',
        where:
          "policy_kind = 'scope_policy' AND version = 1 AND tenant_id = ? AND id = ? AND last_transition_id = ?",
        params: [input.tenantId, input.id, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async suspendScopePolicyVersion(input: {
    tenantId: string;
    id: string;
    version: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_policy_versions SET status = 'suspended', last_transition_id = ?
         WHERE policy_kind = 'scope_policy' AND policy_id = ? AND version = ? AND status = 'active'
           AND EXISTS (SELECT 1 FROM agent_policy_definitions p
             WHERE p.policy_kind = 'scope_policy' AND p.version = 1
               AND p.id = agent_policy_versions.policy_id AND p.tenant_id = ?)`,
        params: [input.audit.id, input.id, input.version, input.tenantId],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: "agent_policy_versions v JOIN agent_policy_definitions p ON p.policy_kind = 'scope_policy' AND p.version = 1 AND p.id = v.policy_id",
        where:
          "v.policy_kind = 'scope_policy' AND p.tenant_id = ? AND v.policy_id = ? AND v.version = ? AND v.last_transition_id = ?",
        params: [input.tenantId, input.id, input.version, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async getScopePolicy(tenantId: string, id: string): Promise<AgentScopePolicyRecord | null> {
    const rows = await this.listScopePolicies(tenantId, { includeSystemManaged: true });
    return rows.find((item) => item.id === id) ?? null;
  }

  async getScopePolicyVersion(
    tenantId: string,
    id: string,
    version: number
  ): Promise<AgentScopePolicyRecord | null> {
    const row = await this.adapter.queryOne<ScopePolicyRow>(
      `SELECT p.id, p.tenant_id, p.name, p.description, p.origin_kind, p.management_mode,
        p.status, p.current_version, v.definition_json, v.definition_digest,
        v.catalog_version, p.created_at, p.updated_at
       FROM agent_policy_definitions p JOIN agent_policy_versions v
        ON v.policy_kind = 'scope_policy' AND v.policy_id = p.id
       WHERE p.policy_kind = 'scope_policy' AND p.version = 1
         AND p.tenant_id = ? AND p.id = ? AND v.version = ? AND v.status = 'active'`,
      [tenantId, id, version]
    );
    return row ? { ...scopePolicy(row), currentVersion: version } : null;
  }

  async createPlan(input: CreateAgentConfigurationPlanInput): Promise<void> {
    const stepsJson = JSON.stringify(
      input.definition.steps.map((step, sequence) => ({
        step_id: step.id,
        sequence,
        operation: step.operation,
        tool_contract_version: step.toolContractVersion,
        input_json: step.input,
        input_digest: input.definitionDigest,
        resource_precondition: step.resourcePrecondition ?? null,
        risk_level: input.risks[sequence],
        status: 'pending',
      }))
    );
    const planStatement: PreparedStatement = {
      sql: `INSERT INTO agent_execution_plans (
        id, version, plan_kind, tenant_id, grant_id, grant_generation, consent_version,
        actor_sub, client_id, definition_json, definition_digest, steps_json,
        status, stage, last_transition_id, expires_at, payload_purge_at,
        created_at, updated_at
      ) VALUES (?, ?, 'configuration', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'validate', ?, ?, ?, ?, ?)`,
      params: [
        input.id,
        input.version,
        input.tenantId,
        input.grantId,
        input.grantGeneration,
        input.consentVersion,
        input.actorSub,
        input.clientId,
        JSON.stringify(input.definition),
        input.definitionDigest,
        stepsJson,
        input.audit.id,
        input.expiresAt,
        input.payloadPurgeAt,
        input.now,
        input.now,
      ],
    };
    await this.adapter.batch([
      planStatement,
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit)),
    ]);
  }

  async getPlan(
    tenantId: string,
    id: string,
    version: number
  ): Promise<AgentConfigurationPlanRecord | null> {
    const row = await this.adapter.queryOne<PlanRow>(
      `SELECT * FROM agent_execution_plans
       WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?`,
      [tenantId, id, version]
    );
    return row ? plan(row) : null;
  }

  async getLatestPlan(tenantId: string, id: string): Promise<AgentConfigurationPlanRecord | null> {
    const row = await this.adapter.queryOne<PlanRow>(
      `SELECT * FROM agent_execution_plans
       WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ?
       ORDER BY version DESC LIMIT 1`,
      [tenantId, id]
    );
    return row ? plan(row) : null;
  }

  async listPlans(tenantId: string, limit = 100): Promise<AgentConfigurationPlanRecord[]> {
    const rows = await this.adapter.query<PlanRow>(
      `SELECT * FROM agent_execution_plans
       WHERE plan_kind = 'configuration' AND tenant_id = ?
       ORDER BY created_at DESC, id DESC, version DESC LIMIT ?`,
      [tenantId, Math.min(Math.max(limit, 1), 200)]
    );
    return rows.map(plan);
  }

  async markPlanReady(input: {
    tenantId: string;
    id: string;
    version: number;
    definitionDigest: string;
    snapshot: JsonObject;
    diff: JsonObject;
    validation: JsonObject;
    now: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_execution_plans SET
          status = 'ready', stage = 'apply', execution_result_json = ?,
          last_transition_id = ?, updated_at = ?
         WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
          AND status = 'draft' AND definition_digest = ?
          AND expires_at > ? AND cancelled_at IS NULL`,
        params: [
          JSON.stringify({
            snapshot: input.snapshot,
            diff: input.diff,
            validation: input.validation,
          }),
          input.audit.id,
          input.now,
          input.tenantId,
          input.id,
          input.version,
          input.definitionDigest,
          input.now,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_execution_plans',
        where:
          "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
        params: [input.tenantId, input.id, input.version, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async claimPlanApply(input: {
    tenantId: string;
    id: string;
    version: number;
    definitionDigest: string;
    now: number;
    audit: AdminAgentAuditWrite;
    confirmationId?: string;
  }): Promise<boolean> {
    let expectedConfirmationJson: string | undefined;
    let consumedConfirmationJson: string | undefined;
    if (input.confirmationId) {
      const existing = await this.adapter.queryOne<{
        grant_id: string | null;
        actor_sub: string | null;
        confirmation_json: string | null;
      }>(
        `SELECT grant_id, actor_sub, confirmation_json FROM agent_execution_plans
         WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
           AND definition_digest = ?`,
        [input.tenantId, input.id, input.version, input.definitionDigest]
      );
      if (!existing?.confirmation_json) return false;
      const parsed = parseStoredConfirmation(existing.confirmation_json);
      if (
        !parsed ||
        parsed.id !== input.confirmationId ||
        parsed.plan_digest !== input.definitionDigest ||
        parsed.grant_id !== existing.grant_id ||
        parsed.actor_sub !== existing.actor_sub ||
        parsed.status !== 'confirmed' ||
        parsed.expires_at <= input.now
      ) {
        return false;
      }
      expectedConfirmationJson = existing.confirmation_json;
      consumedConfirmationJson = JSON.stringify({
        ...parsed,
        status: 'consumed',
        consumed_at: input.now,
        last_transition_id: input.audit.id,
      });
    }
    const results = await this.adapter.batch([
      input.confirmationId
        ? {
            sql: `UPDATE agent_execution_plans SET
              status = 'running', confirmation_json = ?, last_transition_id = ?, updated_at = ?
             WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
              AND status = 'ready' AND stage = 'apply' AND definition_digest = ?
              AND expires_at > ? AND cancelled_at IS NULL AND confirmation_json = ?`,
            params: [
              consumedConfirmationJson!,
              input.audit.id,
              input.now,
              input.tenantId,
              input.id,
              input.version,
              input.definitionDigest,
              input.now,
              expectedConfirmationJson!,
            ],
          }
        : {
            sql: `UPDATE agent_execution_plans SET
              status = 'running', last_transition_id = ?, updated_at = ?
             WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
              AND status = 'ready' AND stage = 'apply' AND definition_digest = ?
              AND expires_at > ? AND cancelled_at IS NULL`,
            params: [
              input.audit.id,
              input.now,
              input.tenantId,
              input.id,
              input.version,
              input.definitionDigest,
              input.now,
            ],
          },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_execution_plans',
        where:
          "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
        params: [input.tenantId, input.id, input.version, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async ensurePlanConfirmation(input: {
    id: string;
    tenantId: string;
    planId: string;
    planVersion: number;
    planDigest: string;
    grantId: string;
    actorSub: string;
    now: number;
    expiresAt: number;
    audit: AdminAgentAuditWrite;
  }): Promise<AgentPlanConfirmationRecord> {
    const confirmationPayload: StoredPlanConfirmation = {
      id: input.id,
      plan_digest: input.planDigest,
      grant_id: input.grantId,
      actor_sub: input.actorSub,
      confirmed_by: null,
      confirmed_at: null,
      consumed_at: null,
      status: 'pending',
      created_at: input.now,
      expires_at: input.expiresAt,
      last_transition_id: input.audit.id,
    };
    await this.adapter.batch([
      {
        sql: `UPDATE agent_execution_plans SET
          confirmation_json = ?, last_transition_id = ?, updated_at = ?
         WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
          AND definition_digest = ? AND confirmation_json IS NULL`,
        params: [
          JSON.stringify(confirmationPayload),
          input.audit.id,
          input.now,
          input.tenantId,
          input.planId,
          input.planVersion,
          input.planDigest,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_execution_plans',
        where:
          "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
        params: [input.tenantId, input.planId, input.planVersion, input.audit.id],
      })),
    ]);
    const confirmation = await this.getPlanConfirmation(
      input.tenantId,
      input.planId,
      input.planVersion,
      input.planDigest
    );
    if (!confirmation) throw new TypeError('Plan confirmation could not be created');
    return confirmation;
  }

  async getPlanConfirmation(
    tenantId: string,
    planId: string,
    planVersion: number,
    planDigest: string
  ): Promise<AgentPlanConfirmationRecord | null> {
    const row = await this.adapter.queryOne<{
      tenant_id: string;
      plan_id: string;
      plan_version: number;
      confirmation_json: string | null;
    }>(
      `SELECT tenant_id, id AS plan_id, version AS plan_version, confirmation_json
       FROM agent_execution_plans
       WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
         AND definition_digest = ? AND confirmation_json IS NOT NULL`,
      [tenantId, planId, planVersion, planDigest]
    );
    if (!row?.confirmation_json) return null;
    const parsed = parseStoredConfirmation(row.confirmation_json);
    if (!parsed || parsed.plan_digest !== planDigest) return null;
    return {
      id: parsed.id,
      tenantId: row.tenant_id,
      planId: row.plan_id,
      planVersion: row.plan_version,
      planDigest: parsed.plan_digest,
      grantId: parsed.grant_id,
      actorSub: parsed.actor_sub,
      confirmedBy: parsed.confirmed_by ?? undefined,
      status: parsed.status,
      expiresAt: parsed.expires_at,
    };
  }

  async confirmPlan(input: {
    tenantId: string;
    confirmationId: string;
    confirmedBy: string;
    planId: string;
    planVersion: number;
    planDigest: string;
    now: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const existing = await this.adapter.queryOne<{ confirmation_json: string | null }>(
      `SELECT confirmation_json FROM agent_execution_plans
       WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
         AND definition_digest = ?`,
      [input.tenantId, input.planId, input.planVersion, input.planDigest]
    );
    if (!existing?.confirmation_json) return false;
    const parsed = parseStoredConfirmation(existing.confirmation_json);
    if (
      !parsed ||
      parsed.id !== input.confirmationId ||
      parsed.plan_digest !== input.planDigest ||
      parsed.status !== 'pending' ||
      parsed.expires_at <= input.now
    ) {
      return false;
    }
    const nextConfirmationJson = JSON.stringify({
      ...parsed,
      status: 'confirmed',
      confirmed_by: input.confirmedBy,
      confirmed_at: input.now,
      last_transition_id: input.audit.id,
    });
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_execution_plans SET
          confirmation_json = ?, last_transition_id = ?, updated_at = ?
         WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
          AND definition_digest = ? AND confirmation_json = ?`,
        params: [
          nextConfirmationJson,
          input.audit.id,
          input.now,
          input.tenantId,
          input.planId,
          input.planVersion,
          input.planDigest,
          existing.confirmation_json,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_execution_plans',
        where:
          "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
        params: [input.tenantId, input.planId, input.planVersion, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async completePlan(input: {
    tenantId: string;
    id: string;
    version: number;
    definitionDigest: string;
    status: 'completed' | 'failed';
    result: JsonObject;
    appliedStepCount: number;
    failedStepId?: string;
    failureKind?: string;
    now: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const existing = await this.adapter.queryOne<{
      execution_result_json: string | null;
      metadata_json: string | null;
    }>(
      `SELECT execution_result_json, metadata_json FROM agent_execution_plans
       WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?`,
      [input.tenantId, input.id, input.version]
    );
    const prevExec = jsonObject(existing?.execution_result_json);
    const prevMeta = jsonObject(existing?.metadata_json);
    const purgeFloor = input.now + 30 * 24 * 60 * 60_000;
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_execution_plans SET
          status = ?, stage = 'verify', execution_result_json = ?, applied_step_count = ?,
          metadata_json = ?, last_transition_id = ?, updated_at = ?,
          payload_purge_at = CASE WHEN payload_purge_at < ? THEN payload_purge_at ELSE ? END
         WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
          AND status = 'running' AND definition_digest = ? AND cancelled_at IS NULL`,
        params: [
          input.status,
          JSON.stringify({ ...(prevExec ?? {}), result: input.result }),
          input.appliedStepCount,
          JSON.stringify({
            ...(prevMeta ?? {}),
            failed_step_id: input.failedStepId ?? null,
            failure_kind: input.failureKind ?? null,
          }),
          input.audit.id,
          input.now,
          purgeFloor,
          purgeFloor,
          input.tenantId,
          input.id,
          input.version,
          input.definitionDigest,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_execution_plans',
        where:
          "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
        params: [input.tenantId, input.id, input.version, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async cancelPlan(input: {
    tenantId: string;
    id: string;
    version: number;
    cancelledBy: string;
    reason: string;
    now: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const purgeFloor = input.now + 30 * 24 * 60 * 60_000;
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_execution_plans SET
          cancelled_at = ?, cancelled_by = ?, cancel_reason = ?,
          last_transition_id = ?, updated_at = ?,
          payload_purge_at = CASE WHEN payload_purge_at < ? THEN payload_purge_at ELSE ? END
         WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
          AND status IN ('draft', 'ready', 'running') AND cancelled_at IS NULL`,
        params: [
          input.now,
          input.cancelledBy,
          input.reason,
          input.audit.id,
          input.now,
          purgeFloor,
          purgeFloor,
          input.tenantId,
          input.id,
          input.version,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_execution_plans',
        where:
          "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
        params: [input.tenantId, input.id, input.version, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async failCancelledRunningPlan(input: {
    tenantId: string;
    id: string;
    version: number;
    definitionDigest: string;
    result: JsonObject;
    appliedStepCount: number;
    failedStepId?: string;
    now: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const existing = await this.adapter.queryOne<{
      execution_result_json: string | null;
      metadata_json: string | null;
    }>(
      `SELECT execution_result_json, metadata_json FROM agent_execution_plans
       WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?`,
      [input.tenantId, input.id, input.version]
    );
    const prevExec = jsonObject(existing?.execution_result_json);
    const prevMeta = jsonObject(existing?.metadata_json);
    const results = await this.adapter.batch([
      {
        sql: `UPDATE agent_execution_plans SET
          status = 'failed', stage = 'verify', execution_result_json = ?, applied_step_count = ?,
          metadata_json = ?, last_transition_id = ?, updated_at = ?
         WHERE plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ?
          AND status = 'running' AND definition_digest = ? AND cancelled_at IS NOT NULL`,
        params: [
          JSON.stringify({ ...(prevExec ?? {}), result: input.result }),
          input.appliedStepCount,
          JSON.stringify({
            ...(prevMeta ?? {}),
            failed_step_id: input.failedStepId ?? null,
            failure_kind: 'plan_cancelled',
          }),
          input.audit.id,
          input.now,
          input.tenantId,
          input.id,
          input.version,
          input.definitionDigest,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'agent_execution_plans',
        where:
          "plan_kind = 'configuration' AND tenant_id = ? AND id = ? AND version = ? AND last_transition_id = ?",
        params: [input.tenantId, input.id, input.version, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }

  async purgeExpiredPayloads(now: number, limit = 100): Promise<number> {
    const result = await this.adapter.execute(
      `UPDATE agent_execution_plans SET
        definition_json = NULL, execution_result_json = NULL, steps_json = '[]',
        payload_purged_at = ?, updated_at = ?
       WHERE (id, version) IN (
        SELECT id, version FROM agent_execution_plans
        WHERE plan_kind = 'configuration' AND payload_purge_at <= ? AND payload_purged_at IS NULL
        LIMIT ?
       )`,
      [now, now, now, Math.min(Math.max(limit, 1), 500)]
    );
    return result.rowsAffected;
  }

  async createSecretRef(input: {
    id: string;
    tenantId: string;
    resourceType: string;
    resourceId?: string;
    purpose: string;
    providerKey: string;
    createdBy: string;
    now: number;
    expiresAt?: number;
    audit: AdminAgentAuditWrite;
  }): Promise<void> {
    await this.adapter.batch([
      {
        sql: `INSERT INTO secret_key_vault (
          id, tenant_id, vault_domain, resource_type, resource_id, purpose, material_ref,
          status, created_by, expires_at, created_at, updated_at
        ) VALUES (?, ?, 'agent_secret', ?, ?, ?, ?, 'active', ?, ?, ?, ?)`,
        params: [
          input.id,
          input.tenantId,
          input.resourceType,
          input.resourceId || null,
          input.purpose,
          input.providerKey,
          input.createdBy,
          input.expiresAt ?? null,
          input.now,
          input.now,
        ],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit)),
    ]);
  }

  async listSecretRefs(tenantId: string, now: number): Promise<AgentSecretRefRecord[]> {
    const rows = await this.adapter.query<{
      id: string;
      tenant_id: string;
      resource_type: string;
      resource_id: string | null;
      purpose: string;
      status: AgentSecretRefRecord['status'];
      created_by: string;
      created_at: number;
      expires_at: number | null;
      revoked_at: number | null;
      revoked_by: string | null;
    }>(
      `SELECT id, tenant_id, resource_type, resource_id, purpose,
        CASE WHEN status = 'active' AND expires_at IS NOT NULL AND expires_at <= ?
          THEN 'expired' ELSE status END AS status,
        created_by, created_at, expires_at, retired_at AS revoked_at, revoked_by
       FROM secret_key_vault
       WHERE vault_domain = 'agent_secret' AND tenant_id = ?
       ORDER BY created_at DESC, id DESC`,
      [now, tenantId]
    );
    return rows.map((row) => ({
      id: row.id,
      tenantId: row.tenant_id,
      resourceType: row.resource_type,
      resourceId: row.resource_id ?? undefined,
      purpose: row.purpose,
      status: row.status,
      createdBy: row.created_by,
      createdAt: row.created_at,
      expiresAt: row.expires_at ?? undefined,
      revokedAt: row.revoked_at ?? undefined,
      revokedBy: row.revoked_by ?? undefined,
    }));
  }

  async resolveActiveSecretRef(input: {
    tenantId: string;
    id: string;
    resourceType: string;
    resourceId?: string;
    purpose: string;
    now: number;
  }): Promise<ResolvedAgentSecretRef | null> {
    const resourceId = input.resourceId || null;
    const rows = await this.adapter.query<{
      id: string;
      tenant_id: string;
      resource_type: string;
      resource_id: string | null;
      purpose: string;
      provider_key: string;
      status: AgentSecretRefRecord['status'];
      created_by: string;
      created_at: number;
      expires_at: number | null;
      revoked_at: number | null;
      revoked_by: string | null;
    }>(
      `SELECT id, tenant_id, resource_type, resource_id, purpose,
        material_ref AS provider_key, status,
        created_by, created_at, expires_at, retired_at AS revoked_at, revoked_by
       FROM secret_key_vault
       WHERE vault_domain = 'agent_secret' AND tenant_id = ? AND id = ? AND resource_type = ?
         AND (resource_id = ? OR (resource_id IS NULL AND ? IS NULL)) AND purpose = ?
         AND status = 'active' AND (expires_at IS NULL OR expires_at > ?)
       LIMIT 1`,
      [
        input.tenantId,
        input.id,
        input.resourceType,
        resourceId,
        resourceId,
        input.purpose,
        input.now,
      ]
    );
    const row = rows[0];
    return row
      ? {
          id: row.id,
          tenantId: row.tenant_id,
          resourceType: row.resource_type,
          resourceId: row.resource_id ?? undefined,
          purpose: row.purpose,
          providerKey: row.provider_key,
          status: row.status,
          createdBy: row.created_by,
          createdAt: row.created_at,
          expiresAt: row.expires_at ?? undefined,
          revokedAt: row.revoked_at ?? undefined,
          revokedBy: row.revoked_by ?? undefined,
        }
      : null;
  }

  async revokeSecretRef(input: {
    tenantId: string;
    id: string;
    revokedBy: string;
    now: number;
    audit: AdminAgentAuditWrite;
  }): Promise<boolean> {
    const results = await this.adapter.batch([
      {
        sql: `UPDATE secret_key_vault SET
          status = 'revoked', retired_at = ?, revoked_by = ?, last_transition_id = ?, updated_at = ?
         WHERE vault_domain = 'agent_secret' AND tenant_id = ? AND id = ? AND status = 'active'`,
        params: [input.now, input.revokedBy, input.audit.id, input.now, input.tenantId, input.id],
      },
      ...(await prepareAdminAgentAuditStatements(this.auditWriter, this.adapter, input.audit, {
        from: 'secret_key_vault',
        where:
          "vault_domain = 'agent_secret' AND tenant_id = ? AND id = ? AND last_transition_id = ?",
        params: [input.tenantId, input.id, input.audit.id],
      })),
    ]);
    return (results[0]?.rowsAffected ?? 0) === 1;
  }
}
