import type {
  ControlShardCleanupApprovalRequest,
  ControlShardCleanupRetryRequest,
  ControlShardCleanupView,
  ControlShardQuarantineRequest,
  ControlShardQuarantineRetryRequest,
} from '@authrim/ar-lib-core/control-plane';

const SNAPSHOT_TTL_SECONDS = 30 * 60;
const SAFE_LIMIT_MAX = 100;

interface StoredQuarantinePayload {
  reasonCode: string;
  requestedById: string;
  denyRegistryGeneration: number;
  minimumRuntimeGeneration: number;
  replacementShardIds: string[];
  activeReferenceCount: number;
  registryVerifiedAt: number | null;
  referencesVerifiedAt: number | null;
  readyAt: number | null;
  releasedAt: number | null;
  cleanedAt: number | null;
}

interface StoredQuarantineTenantPayload {
  dataRole: string;
  residencyPartition: string;
  previousShardId: string;
  replacementShardId: string | null;
  evacuatedAt: number | null;
  minimumRuntimeGeneration: number;
  observedRuntimeGeneration: number | null;
  observedQuarantineDenyGeneration: number | null;
  snapshotPublishedAt: number | null;
  snapshotExpiresAt: number | null;
  verifiedAt: number | null;
}

interface StoredCleanupPayload {
  quarantineOperationId: string;
  bindingRef: string;
  desiredResourceId: string;
  exportMode: 'skipped' | 'manual_verified';
  exportEvidenceId: string | null;
  exportReference: string | null;
  exportVerifiedAt: number | null;
  deleteDatabase: boolean;
  approvedById: string;
  approvalIdempotencyKey: string;
  approvedAt: number;
  destructiveGateObservedAt: number | null;
}

interface CleanupViewRow {
  environment_id: string;
  shard_id: string;
  data_role: ControlShardCleanupView['dataRole'];
  residency_partition: string;
  binding_ref: string;
  provider_database_id: string;
  database_name: string;
  shard_status: ControlShardCleanupView['shardStatus'];
  quarantine_operation_id: string | null;
  quarantine_state: ControlShardCleanupView['quarantineState'];
  quarantine_operation_state: ControlShardCleanupView['quarantineOperationState'];
  deny_registry_generation: number | null;
  drain_not_before: number | null;
  registry_verified_at: number | null;
  references_verified_at: number | null;
  cleanup_operation_id: string | null;
  cleanup_state: ControlShardCleanupView['cleanupState'];
  export_mode: ControlShardCleanupView['exportMode'];
  delete_database: boolean | null;
  quarantine_error_code: string | null;
  cleanup_error_code: string | null;
  created_at: number;
  updated_at: number;
}

interface CleanupBindingRow {
  service_name: string | null;
  binding_ref: string | null;
  status: ControlShardCleanupView['bindings'][number]['state'];
  last_error_code: string | null;
  updated_at: number;
}

interface ExistingOperationRow {
  operation_id: string;
  operation_kind: string;
  shard_id: string | null;
  requested_by_id: string;
  quarantine_operation_id: string | null;
  export_mode: 'skipped' | 'manual_verified' | null;
  export_evidence_id: string | null;
  delete_database: number | null;
}

export interface ShardQuarantineTarget {
  operationId: string;
  environmentId: string;
  shardId: string;
  bindingRef: string;
  databaseId: string;
  denyRegistryGeneration: number;
  drainNotBefore: number;
  retryBudgetStartedAt: number;
  tenants: Array<{
    tenantId: string;
    minimumRuntimeGeneration: number;
  }>;
}

export interface ShardCleanupTarget {
  operationId: string;
  environmentId: string;
  shardId: string;
  bindingRef: string;
  databaseId: string;
  databaseName: string;
  state: NonNullable<ControlShardCleanupView['cleanupState']>;
  deleteDatabase: boolean;
  retryBudgetStartedAt: number;
}

export interface ShardCleanupBindingTarget {
  operationId: string;
  environmentId: string;
  workerScriptName: string;
  bindingRef: string;
  databaseId: string;
  state: 'pending' | 'removing' | 'removed' | 'blocked';
  expectedSourceVersionId: string | null;
  previousDeploymentId: string | null;
  patchResultVersionId: string | null;
  patchResultDeploymentId: string | null;
  previousRestoreSettingsJson: string | null;
}

export interface ShardCleanupDeploymentLease {
  environmentId: string;
  workerScriptName: string;
  operationId: string;
  fencingToken: number;
  expectedSourceVersionId: string;
  mutationStarted: boolean;
}

function safeLimit(limit: number): number {
  if (!Number.isFinite(limit)) throw new Error('control_shard_cleanup_limit_invalid');
  return Math.max(1, Math.min(Math.floor(limit), SAFE_LIMIT_MAX));
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall through to empty object.
  }
  return {};
}

function parseQuarantinePayload(raw: string | null | undefined): StoredQuarantinePayload {
  const parsed = parseJsonObject(raw);
  return {
    reasonCode: typeof parsed.reasonCode === 'string' ? parsed.reasonCode : 'operator_quarantine',
    requestedById: typeof parsed.requestedById === 'string' ? parsed.requestedById : '',
    denyRegistryGeneration:
      typeof parsed.denyRegistryGeneration === 'number' ? parsed.denyRegistryGeneration : 0,
    minimumRuntimeGeneration:
      typeof parsed.minimumRuntimeGeneration === 'number' ? parsed.minimumRuntimeGeneration : 0,
    replacementShardIds: Array.isArray(parsed.replacementShardIds)
      ? parsed.replacementShardIds.filter((item): item is string => typeof item === 'string')
      : [],
    activeReferenceCount:
      typeof parsed.activeReferenceCount === 'number' ? parsed.activeReferenceCount : 0,
    registryVerifiedAt:
      typeof parsed.registryVerifiedAt === 'number' ? parsed.registryVerifiedAt : null,
    referencesVerifiedAt:
      typeof parsed.referencesVerifiedAt === 'number' ? parsed.referencesVerifiedAt : null,
    readyAt: typeof parsed.readyAt === 'number' ? parsed.readyAt : null,
    releasedAt: typeof parsed.releasedAt === 'number' ? parsed.releasedAt : null,
    cleanedAt: typeof parsed.cleanedAt === 'number' ? parsed.cleanedAt : null,
  };
}

function parseQuarantineTenantPayload(
  raw: string | null | undefined
): StoredQuarantineTenantPayload {
  const parsed = parseJsonObject(raw);
  return {
    dataRole: typeof parsed.dataRole === 'string' ? parsed.dataRole : 'tenant_core/default',
    residencyPartition:
      typeof parsed.residencyPartition === 'string' ? parsed.residencyPartition : 'default',
    previousShardId: typeof parsed.previousShardId === 'string' ? parsed.previousShardId : '',
    replacementShardId:
      typeof parsed.replacementShardId === 'string' ? parsed.replacementShardId : null,
    evacuatedAt: typeof parsed.evacuatedAt === 'number' ? parsed.evacuatedAt : null,
    minimumRuntimeGeneration:
      typeof parsed.minimumRuntimeGeneration === 'number' ? parsed.minimumRuntimeGeneration : 0,
    observedRuntimeGeneration:
      typeof parsed.observedRuntimeGeneration === 'number'
        ? parsed.observedRuntimeGeneration
        : null,
    observedQuarantineDenyGeneration:
      typeof parsed.observedQuarantineDenyGeneration === 'number'
        ? parsed.observedQuarantineDenyGeneration
        : null,
    snapshotPublishedAt:
      typeof parsed.snapshotPublishedAt === 'number' ? parsed.snapshotPublishedAt : null,
    snapshotExpiresAt:
      typeof parsed.snapshotExpiresAt === 'number' ? parsed.snapshotExpiresAt : null,
    verifiedAt: typeof parsed.verifiedAt === 'number' ? parsed.verifiedAt : null,
  };
}

function parseCleanupPayload(raw: string | null | undefined): StoredCleanupPayload | null {
  const parsed = parseJsonObject(raw);
  if (
    typeof parsed.quarantineOperationId !== 'string' ||
    (parsed.exportMode !== 'skipped' && parsed.exportMode !== 'manual_verified') ||
    typeof parsed.deleteDatabase !== 'boolean'
  ) {
    return null;
  }
  return {
    quarantineOperationId: parsed.quarantineOperationId,
    bindingRef: typeof parsed.bindingRef === 'string' ? parsed.bindingRef : '',
    desiredResourceId: typeof parsed.desiredResourceId === 'string' ? parsed.desiredResourceId : '',
    exportMode: parsed.exportMode,
    exportEvidenceId: typeof parsed.exportEvidenceId === 'string' ? parsed.exportEvidenceId : null,
    exportReference: typeof parsed.exportReference === 'string' ? parsed.exportReference : null,
    exportVerifiedAt: typeof parsed.exportVerifiedAt === 'number' ? parsed.exportVerifiedAt : null,
    deleteDatabase: parsed.deleteDatabase,
    approvedById: typeof parsed.approvedById === 'string' ? parsed.approvedById : '',
    approvalIdempotencyKey:
      typeof parsed.approvalIdempotencyKey === 'string' ? parsed.approvalIdempotencyKey : '',
    approvedAt: typeof parsed.approvedAt === 'number' ? parsed.approvedAt : 0,
    destructiveGateObservedAt:
      typeof parsed.destructiveGateObservedAt === 'number'
        ? parsed.destructiveGateObservedAt
        : null,
  };
}

function mapShardStatus(
  shardStatus: string,
  resourceProvisioningState: string
): ControlShardCleanupView['shardStatus'] {
  if (resourceProvisioningState === 'deleted') return 'deleted';
  if (resourceProvisioningState === 'deleting') return 'deleting';
  if (shardStatus === 'failed') return 'failed';
  return 'retired';
}

function mapCleanupState(status: string | null): ControlShardCleanupView['cleanupState'] {
  if (!status) return null;
  if (status === 'completed' || status === 'succeeded') return 'succeeded';
  if (
    status === 'approved' ||
    status === 'removing_bindings' ||
    status === 'deleting_database' ||
    status === 'verifying_absence' ||
    status === 'blocked'
  ) {
    return status;
  }
  return null;
}

function availableActions(
  row: CleanupViewRow,
  destructiveOperationsEnabled: boolean
): ControlShardCleanupView['availableActions'] {
  const actions: ControlShardCleanupView['availableActions'] = [];
  if (
    (row.shard_status === 'retired' || row.shard_status === 'failed') &&
    row.quarantine_state === 'none' &&
    row.quarantine_operation_id === null
  ) {
    actions.push('quarantine');
  }
  if (row.quarantine_operation_state === 'blocked') {
    actions.push('retry_quarantine');
  }
  if (row.quarantine_operation_state === 'ready_for_cleanup' && row.cleanup_operation_id === null) {
    actions.push('approve_cleanup');
  }
  if (row.cleanup_state === 'blocked' && destructiveOperationsEnabled) {
    actions.push('retry_cleanup');
  }
  return actions;
}

export class D1ShardCleanupRepository {
  constructor(private readonly db: D1Database) {}

  private async bindings(operationId: string | null): Promise<ControlShardCleanupView['bindings']> {
    if (!operationId) return [];
    const result = await this.db
      .prepare(
        `SELECT service_name, binding_ref, status, last_error_code, updated_at
           FROM control_operation_targets
          WHERE operation_id = ? AND target_kind = 'shard_cleanup_binding'
          ORDER BY service_name, binding_ref`
      )
      .bind(operationId)
      .all<CleanupBindingRow>();
    return result.results.map((row) => ({
      workerScriptName: row.service_name ?? '',
      bindingRef: row.binding_ref ?? '',
      state: row.status,
      lastErrorCode: row.last_error_code,
      updatedAt: row.updated_at,
    }));
  }

  private async rows(environmentId: string, shardId?: string): Promise<CleanupViewRow[]> {
    const [shardRows, targetRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT shard.environment_id, shard.shard_id, shard.data_role,
                  shard.residency_partition, shard.binding_ref,
                  res.provider_resource_id AS provider_database_id,
                  res.deterministic_name AS database_name,
                  res.provisioning_state AS resource_provisioning_state,
                  shard.status AS raw_shard_status,
                  shard.created_at, shard.updated_at
             FROM control_tenant_shards shard
             JOIN control_resources res
               ON res.resource_id = shard.desired_resource_id
              AND res.environment_id = shard.environment_id
              AND res.resource_class = 'managed'
              AND res.resource_kind IN ('d1', 'relational_db')
              AND res.provider_resource_id IS NOT NULL
            WHERE shard.environment_id = ?
              AND (
                shard.status IN ('failed', 'retired', 'quarantined') OR
                res.provisioning_state IN ('deleting', 'deleted')
              )
              AND (? IS NULL OR shard.shard_id = ?)
            ORDER BY shard.updated_at DESC, shard.shard_id
            LIMIT 100`
        )
        .bind(environmentId, shardId ?? null, shardId ?? null)
        .all<{
          environment_id: string;
          shard_id: string;
          data_role: ControlShardCleanupView['dataRole'];
          residency_partition: string;
          binding_ref: string;
          provider_database_id: string;
          database_name: string;
          resource_provisioning_state: string;
          raw_shard_status: string;
          created_at: number;
          updated_at: number;
        }>(),
      this.db
        .prepare(
          `SELECT operation_id, target_kind, subject_id, status, not_before_at,
                  last_error_code, payload_json, created_at, updated_at
             FROM control_operation_targets
            WHERE environment_id = ?
              AND target_kind IN ('shard_quarantine', 'shard_cleanup')
              AND (? IS NULL OR subject_id = ?)
            ORDER BY created_at DESC, operation_id DESC`
        )
        .bind(environmentId, shardId ?? null, shardId ?? null)
        .all<{
          operation_id: string;
          target_kind: 'shard_quarantine' | 'shard_cleanup';
          subject_id: string | null;
          status: string;
          not_before_at: number | null;
          last_error_code: string | null;
          payload_json: string;
          created_at: number;
          updated_at: number;
        }>(),
    ]);

    const quarantineByShard = new Map<string, (typeof targetRows.results)[number]>();
    const cleanupByQuarantineOp = new Map<string, (typeof targetRows.results)[number]>();
    for (const target of targetRows.results) {
      if (!target.subject_id) continue;
      if (target.target_kind === 'shard_quarantine') {
        if (target.status === 'aborted' || target.status === 'released') continue;
        if (!quarantineByShard.has(target.subject_id)) {
          quarantineByShard.set(target.subject_id, target);
        }
      } else if (target.target_kind === 'shard_cleanup') {
        if (target.status === 'aborted') continue;
        const parsed = parseCleanupPayload(target.payload_json);
        if (parsed && !cleanupByQuarantineOp.has(parsed.quarantineOperationId)) {
          cleanupByQuarantineOp.set(parsed.quarantineOperationId, target);
        }
      }
    }

    return shardRows.results.map((shard) => {
      const quarantine = quarantineByShard.get(shard.shard_id) ?? null;
      const quarantinePayload = quarantine ? parseQuarantinePayload(quarantine.payload_json) : null;
      const cleanup = quarantine
        ? (cleanupByQuarantineOp.get(quarantine.operation_id) ?? null)
        : null;
      const cleanupPayload = cleanup ? parseCleanupPayload(cleanup.payload_json) : null;

      let quarantineState: ControlShardCleanupView['quarantineState'] = 'none';
      let quarantineOpState: ControlShardCleanupView['quarantineOperationState'] = null;
      let quarantineOpId: string | null = null;
      if (quarantine) {
        if (quarantine.status === 'canceled') {
          quarantineState = 'none';
          quarantineOpState = null;
          quarantineOpId = null;
        } else if (quarantine.status === 'ready_for_cleanup' || quarantine.status === 'cleaned') {
          quarantineState = 'quarantined';
          quarantineOpState = 'ready_for_cleanup';
          quarantineOpId = quarantine.operation_id;
        } else {
          quarantineState = 'quarantining';
          quarantineOpState = quarantine.status === 'blocked' ? 'blocked' : 'draining';
          quarantineOpId = quarantine.operation_id;
        }
      }

      return {
        environment_id: shard.environment_id,
        shard_id: shard.shard_id,
        data_role: shard.data_role,
        residency_partition: shard.residency_partition,
        binding_ref: shard.binding_ref,
        provider_database_id: shard.provider_database_id,
        database_name: shard.database_name,
        shard_status: mapShardStatus(shard.raw_shard_status, shard.resource_provisioning_state),
        quarantine_operation_id: quarantineOpId,
        quarantine_state: quarantineState,
        quarantine_operation_state: quarantineOpState,
        deny_registry_generation: quarantinePayload?.denyRegistryGeneration ?? null,
        drain_not_before: quarantine?.not_before_at ?? null,
        registry_verified_at: quarantinePayload?.registryVerifiedAt ?? null,
        references_verified_at: quarantinePayload?.referencesVerifiedAt ?? null,
        cleanup_operation_id: cleanup?.operation_id ?? null,
        cleanup_state: mapCleanupState(cleanup?.status ?? null),
        export_mode: cleanupPayload?.exportMode ?? null,
        delete_database: cleanupPayload ? cleanupPayload.deleteDatabase : null,
        quarantine_error_code: quarantine?.last_error_code ?? null,
        cleanup_error_code: cleanup?.last_error_code ?? null,
        created_at: shard.created_at,
        updated_at: Math.max(
          shard.updated_at,
          quarantine?.updated_at ?? 0,
          cleanup?.updated_at ?? 0
        ),
      };
    });
  }

  async list(
    environmentId: string,
    destructiveOperationsEnabled: boolean
  ): Promise<ControlShardCleanupView[]> {
    const rows = await this.rows(environmentId);
    return Promise.all(rows.map((row) => this.view(row, destructiveOperationsEnabled)));
  }

  async get(
    environmentId: string,
    shardId: string,
    destructiveOperationsEnabled: boolean
  ): Promise<ControlShardCleanupView | null> {
    const row = (await this.rows(environmentId, shardId))[0];
    return row ? this.view(row, destructiveOperationsEnabled) : null;
  }

  private async view(
    row: CleanupViewRow,
    destructiveOperationsEnabled: boolean
  ): Promise<ControlShardCleanupView> {
    const bindings = await this.bindings(row.cleanup_operation_id);
    return {
      environmentId: row.environment_id,
      shardId: row.shard_id,
      dataRole: row.data_role,
      residencyPartition: row.residency_partition,
      bindingRef: row.binding_ref,
      databaseId: row.provider_database_id,
      databaseName: row.database_name,
      shardStatus: row.shard_status,
      quarantineOperationId: row.quarantine_operation_id,
      quarantineState: row.quarantine_state,
      quarantineOperationState: row.quarantine_operation_state,
      denyRegistryGeneration: row.deny_registry_generation,
      drainNotBefore: row.drain_not_before,
      registryVerifiedAt: row.registry_verified_at,
      referencesVerifiedAt: row.references_verified_at,
      cleanupOperationId: row.cleanup_operation_id,
      cleanupState: row.cleanup_state,
      exportMode: row.export_mode,
      deleteDatabase: row.delete_database,
      destructiveOperationsEnabled,
      availableActions: availableActions(row, destructiveOperationsEnabled),
      bindings,
      lastErrorCode: row.cleanup_error_code ?? row.quarantine_error_code,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
  }

  async findExistingOperation(
    environmentId: string,
    idempotencyKey: string
  ): Promise<ExistingOperationRow | null> {
    const row = await this.db
      .prepare(
        `SELECT operation.operation_id, operation.operation_kind, operation.requested_by_id,
                target.target_kind, target.subject_id, target.payload_json
           FROM control_operations operation
           LEFT JOIN control_operation_targets target
             ON target.operation_id = operation.operation_id
            AND target.target_kind IN ('shard_quarantine', 'shard_cleanup')
            AND target.target_key IN ('quarantine', 'cleanup')
          WHERE operation.environment_id = ? AND operation.idempotency_key = ?`
      )
      .bind(environmentId, idempotencyKey)
      .first<{
        operation_id: string;
        operation_kind: string;
        requested_by_id: string | null;
        target_kind: string | null;
        subject_id: string | null;
        payload_json: string | null;
      }>();
    if (!row) return null;
    const cleanupPayload =
      row.target_kind === 'shard_cleanup' ? parseCleanupPayload(row.payload_json) : null;
    return {
      operation_id: row.operation_id,
      operation_kind: row.operation_kind,
      shard_id: row.subject_id,
      requested_by_id: row.requested_by_id ?? '',
      quarantine_operation_id: cleanupPayload?.quarantineOperationId ?? null,
      export_mode: cleanupPayload?.exportMode ?? null,
      export_evidence_id: cleanupPayload?.exportEvidenceId ?? null,
      delete_database: cleanupPayload === null ? null : cleanupPayload.deleteDatabase ? 1 : 0,
    };
  }

  async startQuarantine(input: {
    environmentId: string;
    operationId: string;
    request: ControlShardQuarantineRequest;
    now: number;
  }): Promise<void> {
    const [shardRow, activeRefs, retiredTenants] = await Promise.all([
      this.db
        .prepare(
          `SELECT shard.shard_id, shard.data_role, shard.residency_partition, shard.status,
                  res.provisioning_state
             FROM control_tenant_shards shard
             JOIN control_resources res
               ON res.resource_id = shard.desired_resource_id
              AND res.environment_id = shard.environment_id
              AND res.resource_class = 'managed'
            WHERE shard.environment_id = ? AND shard.shard_id = ?`
        )
        .bind(input.environmentId, input.request.shardId)
        .first<{
          shard_id: string;
          data_role: string;
          residency_partition: string;
          status: string;
          provisioning_state: string;
        }>(),
      this.countActiveReferences({
        environmentId: input.environmentId,
        shardId: input.request.shardId,
      }),
      this.db
        .prepare(
          `SELECT assignment.tenant_id,
                  COALESCE(route.secondary_generation, route.generation) AS pub_generation,
                  route.subject_key AS route_tenant
             FROM control_tenant_shard_assignments assignment
             LEFT JOIN control_registry_publications route
               ON route.environment_id = assignment.environment_id
              AND route.publication_kind = 'tenant_route_state'
              AND route.tenant_id = assignment.tenant_id
            WHERE assignment.environment_id = ?
              AND assignment.record_kind = 'shard_assignment'
              AND assignment.shard_id = ?
              AND assignment.state = 'retired'
            GROUP BY assignment.tenant_id, COALESCE(route.secondary_generation, route.generation),
                     route.subject_key
            ORDER BY assignment.tenant_id`
        )
        .bind(input.environmentId, input.request.shardId)
        .all<{
          tenant_id: string;
          pub_generation: number | null;
          route_tenant: string | null;
        }>(),
    ]);

    if (
      !shardRow ||
      (shardRow.status !== 'failed' && shardRow.status !== 'retired') ||
      shardRow.provisioning_state === 'deleting' ||
      shardRow.provisioning_state === 'deleted' ||
      activeRefs > 0
    ) {
      throw new Error('control_shard_quarantine_conflict');
    }

    if (
      retiredTenants.results.some(
        (tenant) => tenant.route_tenant === null || tenant.pub_generation === null
      )
    ) {
      throw new Error('control_shard_quarantine_registry_route_missing');
    }

    let denyGeneration = 0;
    for (const tenant of retiredTenants.results) {
      if ((tenant.pub_generation ?? 0) > denyGeneration) {
        denyGeneration = tenant.pub_generation ?? 0;
      }
    }

    const drainNotBefore = input.now + SNAPSHOT_TTL_SECONDS;
    const quarantinePayload: StoredQuarantinePayload = {
      reasonCode: input.request.reasonCode,
      requestedById: input.request.requestedById,
      denyRegistryGeneration: denyGeneration,
      minimumRuntimeGeneration: denyGeneration,
      replacementShardIds: [],
      activeReferenceCount: 0,
      registryVerifiedAt: null,
      referencesVerifiedAt: null,
      readyAt: null,
      releasedAt: null,
      cleanedAt: null,
    };

    const tenantInserts = retiredTenants.results.map((tenant) => {
      const tenantPayload: StoredQuarantineTenantPayload = {
        dataRole: shardRow.data_role,
        residencyPartition: shardRow.residency_partition,
        previousShardId: input.request.shardId,
        replacementShardId: null,
        evacuatedAt: input.now,
        minimumRuntimeGeneration: tenant.pub_generation ?? 0,
        observedRuntimeGeneration: null,
        observedQuarantineDenyGeneration: null,
        snapshotPublishedAt: null,
        snapshotExpiresAt: null,
        verifiedAt: null,
      };
      return this.db
        .prepare(
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, subject_id,
             secondary_key, status, payload_json, created_at, updated_at
           )
           SELECT operation_id, 'shard_quarantine_tenant', ?, environment_id, ?,
                  ?, 'pending', ?, ?, ?
             FROM control_operations WHERE operation_id = ? AND environment_id = ?`
        )
        .bind(
          tenant.tenant_id,
          input.request.shardId,
          tenant.tenant_id,
          JSON.stringify(tenantPayload),
          input.now,
          input.now,
          input.operationId,
          input.environmentId
        );
    });

    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, requested_by_id, attempt_count, next_attempt_at,
             retry_budget_started_at, created_at, updated_at
           )
           SELECT ?, ?, 'quarantine_shard', ?, 'running', 'admin', ?, 1, ?, ?, ?, ?
             FROM control_tenant_shards shard
            WHERE shard.environment_id = ? AND shard.shard_id = ?
              AND shard.status IN ('failed', 'retired')
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets existing_q
                 WHERE existing_q.environment_id = shard.environment_id
                   AND existing_q.target_kind = 'shard_quarantine'
                   AND existing_q.subject_id = shard.shard_id
                   AND existing_q.status NOT IN ('released', 'cleaned', 'aborted', 'canceled')
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_tenant_shard_assignments assignment
                 WHERE assignment.environment_id = shard.environment_id
                   AND assignment.record_kind = 'shard_assignment'
                   AND assignment.shard_id = shard.shard_id
                   AND assignment.state IN ('pending', 'active')
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_tenant_allocations allocation
                 WHERE allocation.environment_id = shard.environment_id
                   AND allocation.shard_id = shard.shard_id
                   AND allocation.reservation_state IN ('reserved', 'committed')
              )
              AND NOT EXISTS (
                SELECT 1 FROM control_registry_publications route
                 WHERE route.environment_id = shard.environment_id
                   AND route.publication_kind = 'tenant_route_state'
                   AND route.referenced_shard_ids LIKE '%|' || shard.shard_id || '|%'
              )`
        )
        .bind(
          input.operationId,
          input.environmentId,
          input.request.idempotencyKey,
          input.request.requestedById,
          input.now,
          input.now,
          input.now,
          input.now,
          input.environmentId,
          input.request.shardId
        ),
      this.db
        .prepare(
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, subject_id,
             secondary_key, status, not_before_at, payload_json, created_at, updated_at
           )
           SELECT operation_id, 'shard_quarantine', 'quarantine', environment_id, ?,
                  ?, 'draining', ?, ?, ?, ?
             FROM control_operations WHERE operation_id = ? AND environment_id = ?`
        )
        .bind(
          input.request.shardId,
          shardRow.data_role,
          drainNotBefore,
          JSON.stringify(quarantinePayload),
          input.now,
          input.now,
          input.operationId,
          input.environmentId
        ),
      this.db
        .prepare(
          `UPDATE control_tenant_shards
              SET allocation_status = 'closed', updated_at = ?
            WHERE environment_id = ? AND shard_id = ? AND status IN ('failed', 'retired')
              AND EXISTS (
                SELECT 1 FROM control_operations operation
                 WHERE operation.operation_id = ? AND operation.environment_id = ?
              )`
        )
        .bind(
          input.now,
          input.environmentId,
          input.request.shardId,
          input.operationId,
          input.environmentId
        ),
      ...[
        ['disable_allocation', 10, 'succeeded', input.now],
        ['verify_registry_snapshot', 20, 'waiting_retry', null],
        ['wait_snapshot_drain', 30, 'waiting_retry', null],
        ['verify_zero_references', 40, 'queued', null],
        ['ready_for_cleanup', 50, 'queued', null],
      ].map(([stepKey, displayOrder, status, completedAt]) =>
        this.db
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, display_order,
               status, attempt_count, next_attempt_at, started_at, completed_at,
               created_at, updated_at
             )
             SELECT operation_id, 'step', ?, environment_id, ?, ?, ?, ?, ?, ?, ?, ?
               FROM control_operations WHERE operation_id = ?`
          )
          .bind(
            stepKey,
            displayOrder,
            status,
            status === 'succeeded' ? 1 : 0,
            status === 'waiting_retry' ? input.now : null,
            status === 'succeeded' ? input.now : null,
            completedAt,
            input.now,
            input.now,
            input.operationId
          )
      ),
      ...tenantInserts,
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, environment_id, operation_id, 'control.shard.quarantine.requested',
                  'admin', ?, 'd1', ?, 'succeeded', ?, ?
             FROM control_operations WHERE operation_id = ? AND environment_id = ?`
        )
        .bind(
          `audit:${input.operationId}:quarantine-requested`,
          input.request.requestedById,
          input.request.shardId,
          JSON.stringify({
            reason_code: input.request.reasonCode,
            drain_not_before: drainNotBefore,
            deny_registry_generation: denyGeneration,
          }),
          input.now,
          input.operationId,
          input.environmentId
        ),
    ]);
    if (
      (results[0]?.meta.changes ?? 0) !== 1 ||
      (results[1]?.meta.changes ?? 0) !== 1 ||
      (results[2]?.meta.changes ?? 0) !== 1
    ) {
      throw new Error('control_shard_quarantine_conflict');
    }
  }

  async listDueQuarantines(limit: number, now: number): Promise<ShardQuarantineTarget[]> {
    const rows = await this.db
      .prepare(
        `SELECT quarantine.operation_id, quarantine.environment_id,
                quarantine.subject_id AS shard_id,
                shard.binding_ref, res.provider_resource_id,
                quarantine.not_before_at AS drain_not_before,
                quarantine.payload_json,
                COALESCE(operation.retry_budget_started_at, operation.created_at) AS retry_budget_started_at
           FROM control_operation_targets quarantine
           JOIN control_operations operation ON operation.operation_id = quarantine.operation_id
           JOIN control_tenant_shards shard
             ON shard.shard_id = quarantine.subject_id
            AND shard.environment_id = quarantine.environment_id
           JOIN control_resources res
             ON res.resource_id = shard.desired_resource_id
            AND res.environment_id = shard.environment_id
            AND res.resource_class = 'managed'
            AND res.resource_kind IN ('d1', 'relational_db')
            AND res.provider_resource_id IS NOT NULL
          WHERE quarantine.target_kind = 'shard_quarantine'
            AND quarantine.target_key = 'quarantine'
            AND quarantine.status = 'draining'
            AND operation.status IN ('running', 'waiting_retry')
            AND (operation.next_attempt_at IS NULL OR operation.next_attempt_at <= ?)
          ORDER BY operation.updated_at, operation.operation_id
          LIMIT ?`
      )
      .bind(now, safeLimit(limit))
      .all<{
        operation_id: string;
        environment_id: string;
        shard_id: string;
        binding_ref: string;
        provider_resource_id: string;
        drain_not_before: number | null;
        payload_json: string;
        retry_budget_started_at: number;
      }>();
    const targets: ShardQuarantineTarget[] = [];
    for (const row of rows.results) {
      const payload = parseQuarantinePayload(row.payload_json);
      const tenants = await this.db
        .prepare(
          `SELECT target_key AS tenant_id, payload_json
             FROM control_operation_targets
            WHERE operation_id = ? AND target_kind = 'shard_quarantine_tenant'
            ORDER BY target_key`
        )
        .bind(row.operation_id)
        .all<{ tenant_id: string; payload_json: string }>();
      targets.push({
        operationId: row.operation_id,
        environmentId: row.environment_id,
        shardId: row.shard_id,
        bindingRef: row.binding_ref,
        databaseId: row.provider_resource_id,
        denyRegistryGeneration: payload.denyRegistryGeneration,
        drainNotBefore: row.drain_not_before ?? 0,
        retryBudgetStartedAt: row.retry_budget_started_at,
        tenants: tenants.results.map((tenant) => ({
          tenantId: tenant.tenant_id,
          minimumRuntimeGeneration: parseQuarantineTenantPayload(tenant.payload_json)
            .minimumRuntimeGeneration,
        })),
      });
    }
    return targets;
  }

  async countActiveReferences(target: { environmentId: string; shardId: string }): Promise<number> {
    const row = await this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM control_tenant_shard_assignments assignment
             WHERE assignment.environment_id = ?
               AND assignment.record_kind = 'shard_assignment'
               AND assignment.shard_id = ?
               AND assignment.state IN ('pending', 'active')) +
           (SELECT COUNT(*) FROM control_tenant_allocations allocation
             WHERE allocation.environment_id = ? AND allocation.shard_id = ?
               AND allocation.reservation_state IN ('reserved', 'committed')) +
           (SELECT COUNT(*) FROM control_registry_publications route
             WHERE route.environment_id = ?
               AND route.publication_kind = 'tenant_route_state'
               AND route.referenced_shard_ids LIKE '%|' || ? || '|%') AS count`
      )
      .bind(
        target.environmentId,
        target.shardId,
        target.environmentId,
        target.shardId,
        target.environmentId,
        target.shardId
      )
      .first<{ count: number }>();
    if (!row || !Number.isSafeInteger(row.count) || row.count < 0) {
      throw new Error('control_shard_cleanup_reference_count_invalid');
    }
    return row.count;
  }

  async recordQuarantineTenantEvidence(input: {
    operationId: string;
    tenantId: string;
    runtimeGeneration: number;
    quarantineDenyGeneration: number;
    publishedAt: number;
    expiresAt: number;
    now: number;
  }): Promise<void> {
    const current = await this.db
      .prepare(
        `SELECT payload_json FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'shard_quarantine_tenant'
            AND target_key = ?`
      )
      .bind(input.operationId, input.tenantId)
      .first<{ payload_json: string }>();
    if (!current) throw new Error('control_shard_quarantine_registry_generation_stale');
    const payload = parseQuarantineTenantPayload(current.payload_json);
    if (payload.minimumRuntimeGeneration > input.runtimeGeneration) {
      throw new Error('control_shard_quarantine_registry_generation_stale');
    }
    const nextPayload: StoredQuarantineTenantPayload = {
      ...payload,
      observedRuntimeGeneration: input.runtimeGeneration,
      observedQuarantineDenyGeneration: input.quarantineDenyGeneration,
      snapshotPublishedAt: input.publishedAt,
      snapshotExpiresAt: input.expiresAt,
      verifiedAt: input.now,
    };
    const changed = await this.db
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'verified', payload_json = ?, last_error_code = NULL, updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'shard_quarantine_tenant'
            AND target_key = ?
            AND payload_json = ?`
      )
      .bind(
        JSON.stringify(nextPayload),
        input.now,
        input.operationId,
        input.tenantId,
        current.payload_json
      )
      .run();
    if ((changed.meta.changes ?? 0) !== 1) {
      throw new Error('control_shard_quarantine_registry_generation_stale');
    }
  }

  async recordQuarantineWaiting(input: {
    operationId: string;
    registryVerified: boolean;
    referencesVerified: boolean;
    nextAttemptAt: number;
    now: number;
  }): Promise<void> {
    const current = await this.db
      .prepare(
        `SELECT payload_json FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'shard_quarantine'
            AND target_key = 'quarantine'
            AND status = 'draining'`
      )
      .bind(input.operationId)
      .first<{ payload_json: string }>();
    const payload = parseQuarantinePayload(current?.payload_json);
    const nextPayload: StoredQuarantinePayload = {
      ...payload,
      registryVerifiedAt: input.registryVerified
        ? (payload.registryVerifiedAt ?? input.now)
        : payload.registryVerifiedAt,
      referencesVerifiedAt: input.referencesVerified
        ? (payload.referencesVerifiedAt ?? input.now)
        : payload.referencesVerifiedAt,
    };

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET payload_json = ?, last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_quarantine'
              AND target_key = 'quarantine'
              AND status = 'draining'`
        )
        .bind(JSON.stringify(nextPayload), input.now, input.operationId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'waiting_retry', next_attempt_at = ?, last_error_code = NULL,
                  lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND status IN ('running', 'waiting_retry')`
        )
        .bind(input.nextAttemptAt, input.now, input.operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key IN ('verify_registry_snapshot', 'verify_zero_references')
              AND status IN ('queued', 'waiting_retry')`
        )
        .bind(input.now, input.now, input.operationId),
      ...[
        ['verify_registry_snapshot', input.registryVerified],
        ['verify_zero_references', input.referencesVerified],
      ].map(([stepKey, verified]) =>
        this.db
          .prepare(
            `UPDATE control_operation_targets
                SET status = CASE WHEN ? THEN 'succeeded' ELSE 'waiting_retry' END,
                    attempt_count = attempt_count + 1,
                    next_attempt_at = CASE WHEN ? THEN NULL ELSE ? END,
                    started_at = COALESCE(started_at, ?),
                    completed_at = CASE WHEN ? THEN COALESCE(completed_at, ?) ELSE NULL END,
                    updated_at = ?
              WHERE operation_id = ? AND target_kind = 'step' AND target_key = ?
                AND status IN ('queued', 'waiting_retry', 'running')`
          )
          .bind(
            verified ? 1 : 0,
            verified ? 1 : 0,
            input.nextAttemptAt,
            input.now,
            verified ? 1 : 0,
            input.now,
            input.now,
            input.operationId,
            stepKey
          )
      ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND target_key = 'wait_snapshot_drain'
              AND status IN ('queued', 'waiting_retry')`
        )
        .bind(input.now, input.now, input.operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'waiting_retry', attempt_count = attempt_count + 1,
                  next_attempt_at = ?, started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND target_key = 'wait_snapshot_drain'
              AND status IN ('queued', 'waiting_retry', 'running')`
        )
        .bind(input.nextAttemptAt, input.now, input.now, input.operationId),
    ]);
  }

  async markQuarantineReady(operationId: string, now: number): Promise<void> {
    const [quarantineRow, tenantRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT environment_id, subject_id AS shard_id, not_before_at AS drain_not_before,
                  payload_json
             FROM control_operation_targets
            WHERE operation_id = ?
              AND target_kind = 'shard_quarantine'
              AND target_key = 'quarantine'
              AND status = 'draining'`
        )
        .bind(operationId)
        .first<{
          environment_id: string;
          shard_id: string | null;
          drain_not_before: number | null;
          payload_json: string;
        }>(),
      this.db
        .prepare(
          `SELECT payload_json FROM control_operation_targets
            WHERE operation_id = ? AND target_kind = 'shard_quarantine_tenant'`
        )
        .bind(operationId)
        .all<{ payload_json: string }>(),
    ]);

    if (!quarantineRow || !quarantineRow.shard_id || (quarantineRow.drain_not_before ?? 0) > now) {
      throw new Error('control_shard_quarantine_ready_conflict');
    }

    for (const row of tenantRows.results) {
      const tenant = parseQuarantineTenantPayload(row.payload_json);
      if (
        tenant.verifiedAt === null ||
        tenant.observedRuntimeGeneration === null ||
        tenant.observedRuntimeGeneration < tenant.minimumRuntimeGeneration ||
        tenant.snapshotExpiresAt === null ||
        tenant.snapshotExpiresAt <= now
      ) {
        throw new Error('control_shard_quarantine_ready_conflict');
      }
    }

    const payload = parseQuarantinePayload(quarantineRow.payload_json);
    const nextPayload: StoredQuarantinePayload = {
      ...payload,
      registryVerifiedAt: payload.registryVerifiedAt ?? now,
      referencesVerifiedAt: payload.referencesVerifiedAt ?? now,
      readyAt: now,
    };

    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'ready_for_cleanup', payload_json = ?,
                  last_error_code = NULL, completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_quarantine'
              AND target_key = 'quarantine'
              AND status = 'draining'
              AND not_before_at <= ?
              AND payload_json = ?`
        )
        .bind(JSON.stringify(nextPayload), now, now, operationId, now, quarantineRow.payload_json),
      this.db
        .prepare(
          `UPDATE control_tenant_shards
              SET allocation_status = 'closed', updated_at = ?
            WHERE shard_id = ? AND environment_id = ?`
        )
        .bind(now, quarantineRow.shard_id, quarantineRow.environment_id),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'succeeded', next_attempt_at = NULL, last_error_code = NULL,
                  completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND status IN ('running', 'waiting_retry')`
        )
        .bind(now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND status IN ('queued', 'waiting_retry')`
        )
        .bind(now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', next_attempt_at = NULL,
                  started_at = COALESCE(started_at, ?), completed_at = COALESCE(completed_at, ?),
                  attempt_count = CASE WHEN attempt_count >= 1 THEN attempt_count ELSE 1 END,
                  updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND status IN ('queued', 'running', 'waiting_retry')`
        )
        .bind(now, now, now, operationId),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, environment_id, operation_id,
                  'control.shard.quarantine.ready', 'reconciler', 'd1', subject_id,
                  'succeeded', ?, ?
             FROM control_operation_targets
            WHERE operation_id = ?
              AND target_kind = 'shard_quarantine'
              AND target_key = 'quarantine'
              AND status = 'ready_for_cleanup'
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit:${operationId}:quarantine-ready`,
          JSON.stringify({ drain_not_before: quarantineRow.drain_not_before }),
          now,
          operationId
        ),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1 || (results[1]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_shard_quarantine_ready_conflict');
    }
  }

  async markQuarantineBlocked(operationId: string, errorCode: string, now: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_quarantine'
              AND target_key = 'quarantine'
              AND status = 'draining'`
        )
        .bind(errorCode, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', next_attempt_at = NULL, last_error_code = ?,
                  lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND status IN ('running', 'waiting_retry')`
        )
        .bind(errorCode, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', next_attempt_at = NULL, last_error_code = ?, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND status IN ('queued', 'running', 'waiting_retry')`
        )
        .bind(errorCode, now, operationId),
    ]);
  }

  async retryQuarantine(input: {
    environmentId: string;
    request: ControlShardQuarantineRetryRequest;
    now: number;
  }): Promise<string> {
    const eventId = `audit:${input.environmentId}:quarantine-retry:${input.request.idempotencyKey}`;
    const payload = JSON.stringify({
      reason_code: input.request.reasonCode,
      idempotency_key: input.request.idempotencyKey,
    });
    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, quarantine.environment_id, quarantine.operation_id,
                  'control.shard.quarantine.retry', 'admin', ?, 'd1', quarantine.subject_id,
                  'succeeded', ?, ?
             FROM control_operation_targets quarantine
             JOIN control_operations operation ON operation.operation_id = quarantine.operation_id
            WHERE quarantine.operation_id = ? AND quarantine.environment_id = ?
              AND quarantine.target_kind = 'shard_quarantine'
              AND quarantine.target_key = 'quarantine'
              AND quarantine.status = 'blocked' AND operation.status = 'blocked'
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          eventId,
          input.request.requestedById,
          payload,
          input.now,
          input.request.quarantineOperationId,
          input.environmentId
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'draining', last_error_code = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND target_kind = 'shard_quarantine' AND target_key = 'quarantine'
              AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = ?
                   AND audit.actor_id = ? AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          input.now,
          input.request.quarantineOperationId,
          input.environmentId,
          eventId,
          input.request.quarantineOperationId,
          input.request.requestedById,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'running', next_attempt_at = NULL, last_error_code = NULL,
                  retry_budget_started_at = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = ?
                   AND audit.actor_id = ? AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          input.now,
          input.now,
          input.request.quarantineOperationId,
          input.environmentId,
          eventId,
          input.request.quarantineOperationId,
          input.request.requestedById,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', next_attempt_at = NULL,
                  last_error_code = NULL, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = ?
                   AND audit.actor_id = ? AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          input.now,
          input.request.quarantineOperationId,
          eventId,
          input.request.quarantineOperationId,
          input.request.requestedById,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'waiting_retry', next_attempt_at = ?, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND status = 'running'
              AND target_key <> 'ready_for_cleanup'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = ?
                   AND audit.actor_id = ? AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          input.now,
          input.now,
          input.request.quarantineOperationId,
          eventId,
          input.request.quarantineOperationId,
          input.request.requestedById,
          payload
        ),
    ]);
    const row = await this.db
      .prepare(
        `SELECT subject_id AS shard_id FROM control_operation_targets
          WHERE operation_id = ? AND environment_id = ?
            AND target_kind = 'shard_quarantine' AND target_key = 'quarantine'
            AND status = 'draining'
            AND EXISTS (
              SELECT 1 FROM control_audit_events audit
               WHERE audit.event_id = ? AND audit.operation_id = ?
                 AND audit.actor_id = ? AND audit.redacted_payload_json = ?
            )`
      )
      .bind(
        input.request.quarantineOperationId,
        input.environmentId,
        eventId,
        input.request.quarantineOperationId,
        input.request.requestedById,
        payload
      )
      .first<{ shard_id: string }>();
    if (!row) throw new Error('control_shard_quarantine_retry_not_allowed');
    return row.shard_id;
  }

  async approveCleanup(input: {
    environmentId: string;
    operationId: string;
    request: ControlShardCleanupApprovalRequest;
    destructiveOperationsEnabled: boolean;
    now: number;
  }): Promise<string> {
    const quarantine = await this.db
      .prepare(
        `SELECT quarantine.subject_id AS shard_id,
                quarantine.not_before_at AS drain_not_before,
                shard.data_role, shard.binding_ref, shard.desired_resource_id,
                res.provider_resource_id
           FROM control_operation_targets quarantine
           JOIN control_tenant_shards shard
             ON shard.shard_id = quarantine.subject_id
            AND shard.environment_id = quarantine.environment_id
           JOIN control_resources res
             ON res.resource_id = shard.desired_resource_id
            AND res.environment_id = shard.environment_id
            AND res.resource_class = 'managed'
            AND res.resource_kind IN ('d1', 'relational_db')
            AND res.provider_resource_id IS NOT NULL
          WHERE quarantine.operation_id = ?
            AND quarantine.environment_id = ?
            AND quarantine.target_kind = 'shard_quarantine'
            AND quarantine.target_key = 'quarantine'
            AND quarantine.status = 'ready_for_cleanup'
            AND shard.status IN ('failed', 'retired', 'quarantined')
            AND res.provisioning_state NOT IN ('deleting', 'deleted')`
      )
      .bind(input.request.quarantineOperationId, input.environmentId)
      .first<{
        shard_id: string;
        drain_not_before: number | null;
        data_role: string;
        binding_ref: string;
        desired_resource_id: string;
        provider_resource_id: string;
      }>();
    if (!quarantine) throw new Error('control_shard_cleanup_quarantine_required');

    const initialState = input.destructiveOperationsEnabled ? 'approved' : 'blocked';
    const operationStatus = input.destructiveOperationsEnabled ? 'queued' : 'blocked';
    const errorCode = input.destructiveOperationsEnabled
      ? null
      : 'control_destructive_operations_disabled';
    const cleanupPayload: StoredCleanupPayload = {
      quarantineOperationId: input.request.quarantineOperationId,
      bindingRef: quarantine.binding_ref,
      desiredResourceId: quarantine.desired_resource_id,
      exportMode: input.request.exportMode,
      exportEvidenceId: input.request.exportEvidenceId,
      exportReference: input.request.exportEvidenceId,
      exportVerifiedAt: input.request.exportMode === 'manual_verified' ? input.now : null,
      deleteDatabase: input.request.deleteDatabase,
      approvedById: input.request.requestedById,
      approvalIdempotencyKey: input.request.idempotencyKey,
      approvedAt: input.now,
      destructiveGateObservedAt: input.destructiveOperationsEnabled ? input.now : null,
    };

    const results = await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_operations (
             operation_id, environment_id, operation_kind, idempotency_key, status,
             requested_by_type, requested_by_id, attempt_count, next_attempt_at,
             last_error_code, retry_budget_started_at, created_at, updated_at
           ) VALUES (?, ?, 'cleanup_shard', ?, ?, 'admin', ?, 0, ?, ?, ?, ?, ?)`
        )
        .bind(
          input.operationId,
          input.environmentId,
          input.request.idempotencyKey,
          operationStatus,
          input.request.requestedById,
          input.destructiveOperationsEnabled ? input.now : null,
          errorCode,
          input.now,
          input.now,
          input.now
        ),
      this.db
        .prepare(
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, subject_id,
             secondary_key, observed_resource_id, status, not_before_at,
             last_error_code, payload_json, created_at, updated_at
           ) VALUES (?, 'shard_cleanup', 'cleanup', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          input.operationId,
          input.environmentId,
          quarantine.shard_id,
          quarantine.data_role,
          quarantine.provider_resource_id,
          initialState,
          quarantine.drain_not_before,
          errorCode,
          JSON.stringify(cleanupPayload),
          input.now,
          input.now
        ),
      ...[
        ['remove_worker_bindings', 10],
        ['delete_d1', 20],
        ['verify_provider_absence', 30],
        ['finalize_cleanup', 40],
      ].map(([stepKey, displayOrder]) =>
        this.db
          .prepare(
            `INSERT INTO control_operation_targets (
               operation_id, target_kind, target_key, environment_id, display_order,
               status, attempt_count, last_error_code, created_at, updated_at
             ) VALUES (?, 'step', ?, ?, ?, ?, 0, ?, ?, ?)`
          )
          .bind(
            input.operationId,
            stepKey,
            input.environmentId,
            displayOrder,
            operationStatus,
            errorCode,
            input.now,
            input.now
          )
      ),
      this.db
        .prepare(
          `INSERT INTO control_operation_targets (
             operation_id, target_kind, target_key, environment_id, service_name,
             subject_id, binding_ref, observed_resource_id, status, created_at, updated_at
           )
           SELECT ?, 'shard_cleanup_binding', service.service_name || ':' || shard.binding_ref,
                  service.environment_id, service.service_name, shard.shard_id,
                  shard.binding_ref, ?, 'pending', ?, ?
             FROM control_tenant_shards shard
             JOIN control_service_inventory service
               ON service.environment_id = shard.environment_id
              AND service.record_kind = 'service'
              AND service.status = 'active'
              AND service.service_name IS NOT NULL
              AND (
                (shard.data_role = 'tenant_core/default' AND service.requires_tenant_core_default = 1) OR
                (shard.data_role = 'tenant_core/users' AND service.requires_tenant_core_users = 1) OR
                (shard.data_role = 'tenant_pii' AND service.requires_tenant_pii = 1)
              )
            WHERE shard.environment_id = ? AND shard.shard_id = ?
            GROUP BY service.environment_id, service.service_name, shard.shard_id, shard.binding_ref`
        )
        .bind(
          input.operationId,
          quarantine.provider_resource_id,
          input.now,
          input.now,
          input.environmentId,
          quarantine.shard_id
        ),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           ) VALUES (?, ?, ?, 'control.shard.cleanup.approved', 'admin', ?,
                     'd1', ?, 'succeeded', ?, ?)`
        )
        .bind(
          `audit:${input.operationId}:cleanup-approved`,
          input.environmentId,
          input.operationId,
          input.request.requestedById,
          quarantine.shard_id,
          JSON.stringify({
            quarantine_operation_id: input.request.quarantineOperationId,
            export_mode: input.request.exportMode,
            export_evidence_id: input.request.exportEvidenceId,
            delete_database: input.request.deleteDatabase,
            destructive_operations_enabled: input.destructiveOperationsEnabled,
          }),
          input.now
        ),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1 || (results[1]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_shard_cleanup_approval_conflict');
    }
    return quarantine.shard_id;
  }

  async retryCleanup(input: {
    environmentId: string;
    request: ControlShardCleanupRetryRequest;
    now: number;
  }): Promise<string> {
    const eventId = `audit:${input.environmentId}:cleanup-retry:${input.request.idempotencyKey}`;
    const payload = JSON.stringify({
      reason_code: input.request.reasonCode,
      idempotency_key: input.request.idempotencyKey,
    });
    const currentCleanup = await this.db
      .prepare(
        `SELECT payload_json FROM control_operation_targets
          WHERE operation_id = ? AND environment_id = ?
            AND target_kind = 'shard_cleanup' AND target_key = 'cleanup'`
      )
      .bind(input.request.cleanupOperationId, input.environmentId)
      .first<{ payload_json: string }>();
    const parsedCleanup = currentCleanup ? parseCleanupPayload(currentCleanup.payload_json) : null;
    const nextCleanupPayload = parsedCleanup
      ? JSON.stringify({ ...parsedCleanup, destructiveGateObservedAt: input.now })
      : null;

    await this.db.batch([
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, cleanup.environment_id, cleanup.operation_id,
                  'control.shard.cleanup.retry', 'admin', ?, 'd1', cleanup.subject_id,
                  'succeeded', ?, ?
             FROM control_operation_targets cleanup
             JOIN control_operations operation ON operation.operation_id = cleanup.operation_id
            WHERE cleanup.operation_id = ? AND cleanup.environment_id = ?
              AND cleanup.target_kind = 'shard_cleanup' AND cleanup.target_key = 'cleanup'
              AND cleanup.status = 'blocked' AND operation.status = 'blocked'
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          eventId,
          input.request.requestedById,
          payload,
          input.now,
          input.request.cleanupOperationId,
          input.environmentId
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = CASE WHEN status = 'blocked' THEN 'pending' ELSE status END,
                  last_error_code = NULL, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'shard_cleanup_binding'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = ?
                   AND audit.actor_id = ? AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          input.now,
          input.request.cleanupOperationId,
          eventId,
          input.request.cleanupOperationId,
          input.request.requestedById,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = CASE
                    WHEN EXISTS (
                      SELECT 1 FROM control_operation_targets binding
                       WHERE binding.operation_id = control_operation_targets.operation_id
                         AND binding.target_kind = 'shard_cleanup_binding'
                         AND binding.status <> 'removed'
                    ) THEN 'approved'
                    WHEN EXISTS (
                      SELECT 1 FROM control_tenant_shards shard
                        JOIN control_resources res
                          ON res.resource_id = shard.desired_resource_id
                         AND res.environment_id = shard.environment_id
                       WHERE shard.shard_id = control_operation_targets.subject_id
                         AND shard.environment_id = control_operation_targets.environment_id
                         AND res.provisioning_state = 'deleting'
                    ) THEN 'verifying_absence'
                    ELSE 'deleting_database'
                  END,
                  payload_json = COALESCE(?, payload_json),
                  last_error_code = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND target_kind = 'shard_cleanup' AND target_key = 'cleanup'
              AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = ?
                   AND audit.actor_id = ? AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          nextCleanupPayload,
          input.now,
          input.request.cleanupOperationId,
          input.environmentId,
          eventId,
          input.request.cleanupOperationId,
          input.request.requestedById,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'running', next_attempt_at = NULL, last_error_code = NULL,
                  retry_budget_started_at = ?, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = ?
                   AND audit.actor_id = ? AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          input.now,
          input.now,
          input.request.cleanupOperationId,
          input.environmentId,
          eventId,
          input.request.cleanupOperationId,
          input.request.requestedById,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', next_attempt_at = NULL,
                  last_error_code = NULL, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND status = 'blocked'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = ?
                   AND audit.actor_id = ? AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          input.now,
          input.request.cleanupOperationId,
          eventId,
          input.request.cleanupOperationId,
          input.request.requestedById,
          payload
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'waiting_retry', next_attempt_at = ?, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND status = 'running'
              AND EXISTS (
                SELECT 1 FROM control_audit_events audit
                 WHERE audit.event_id = ? AND audit.operation_id = ?
                   AND audit.actor_id = ? AND audit.redacted_payload_json = ?
              )`
        )
        .bind(
          input.now,
          input.now,
          input.request.cleanupOperationId,
          eventId,
          input.request.cleanupOperationId,
          input.request.requestedById,
          payload
        ),
    ]);
    const row = await this.db
      .prepare(
        `SELECT subject_id AS shard_id FROM control_operation_targets
          WHERE operation_id = ? AND environment_id = ?
            AND target_kind = 'shard_cleanup' AND target_key = 'cleanup'
            AND status <> 'blocked'
            AND EXISTS (
              SELECT 1 FROM control_audit_events audit
               WHERE audit.event_id = ? AND audit.operation_id = ?
                 AND audit.actor_id = ? AND audit.redacted_payload_json = ?
            )`
      )
      .bind(
        input.request.cleanupOperationId,
        input.environmentId,
        eventId,
        input.request.cleanupOperationId,
        input.request.requestedById,
        payload
      )
      .first<{ shard_id: string }>();
    if (!row) throw new Error('control_shard_cleanup_retry_not_allowed');
    return row.shard_id;
  }

  async listDueCleanups(limit: number, now: number): Promise<ShardCleanupTarget[]> {
    const result = await this.db
      .prepare(
        `SELECT cleanup.operation_id, cleanup.environment_id,
                cleanup.subject_id AS shard_id,
                shard.binding_ref, cleanup.observed_resource_id AS provider_database_id,
                res.deterministic_name, cleanup.status AS state, cleanup.payload_json,
                COALESCE(operation.retry_budget_started_at, operation.created_at) AS retry_budget_started_at
           FROM control_operation_targets cleanup
           JOIN control_operations operation ON operation.operation_id = cleanup.operation_id
           JOIN control_tenant_shards shard
             ON shard.shard_id = cleanup.subject_id
            AND shard.environment_id = cleanup.environment_id
           JOIN control_resources res
             ON res.resource_id = shard.desired_resource_id
            AND res.environment_id = shard.environment_id
            AND res.resource_class = 'managed'
          WHERE cleanup.target_kind = 'shard_cleanup'
            AND cleanup.target_key = 'cleanup'
            AND cleanup.status IN ('approved', 'removing_bindings', 'deleting_database', 'verifying_absence')
            AND operation.status IN ('queued', 'running', 'waiting_retry')
            AND (operation.next_attempt_at IS NULL OR operation.next_attempt_at <= ?)
          ORDER BY operation.updated_at, operation.operation_id LIMIT ?`
      )
      .bind(now, safeLimit(limit))
      .all<{
        operation_id: string;
        environment_id: string;
        shard_id: string;
        binding_ref: string;
        provider_database_id: string;
        deterministic_name: string;
        state: ShardCleanupTarget['state'];
        payload_json: string;
        retry_budget_started_at: number;
      }>();
    return result.results.map((row) => {
      const parsed = parseCleanupPayload(row.payload_json);
      return {
        operationId: row.operation_id,
        environmentId: row.environment_id,
        shardId: row.shard_id,
        bindingRef: row.binding_ref,
        databaseId: row.provider_database_id,
        databaseName: row.deterministic_name,
        state: row.state,
        deleteDatabase: parsed?.deleteDatabase ?? false,
        retryBudgetStartedAt: row.retry_budget_started_at,
      };
    });
  }

  async getQuarantineTargetForCleanup(operationId: string): Promise<ShardQuarantineTarget> {
    const cleanup = await this.db
      .prepare(
        `SELECT environment_id, subject_id AS shard_id,
                observed_resource_id AS provider_database_id,
                payload_json
           FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'shard_cleanup'
            AND target_key = 'cleanup'`
      )
      .bind(operationId)
      .first<{
        environment_id: string;
        shard_id: string | null;
        provider_database_id: string | null;
        payload_json: string;
      }>();
    const cleanupPayload = cleanup ? parseCleanupPayload(cleanup.payload_json) : null;
    if (!cleanup || !cleanup.shard_id || !cleanup.provider_database_id || !cleanupPayload) {
      throw new Error('control_shard_cleanup_quarantine_required');
    }

    const quarantine = await this.db
      .prepare(
        `SELECT quarantine.operation_id, quarantine.environment_id,
                quarantine.subject_id AS shard_id,
                shard.binding_ref, quarantine.not_before_at AS drain_not_before,
                quarantine.payload_json,
                COALESCE(operation.retry_budget_started_at, operation.created_at) AS retry_budget_started_at
           FROM control_operation_targets quarantine
           JOIN control_operations operation ON operation.operation_id = quarantine.operation_id
           JOIN control_tenant_shards shard
             ON shard.shard_id = quarantine.subject_id
            AND shard.environment_id = quarantine.environment_id
          WHERE quarantine.operation_id = ?
            AND quarantine.environment_id = ?
            AND quarantine.target_kind = 'shard_quarantine'
            AND quarantine.target_key = 'quarantine'
            AND quarantine.status = 'ready_for_cleanup'`
      )
      .bind(cleanupPayload.quarantineOperationId, cleanup.environment_id)
      .first<{
        operation_id: string;
        environment_id: string;
        shard_id: string;
        binding_ref: string;
        drain_not_before: number | null;
        payload_json: string;
        retry_budget_started_at: number;
      }>();
    if (!quarantine) throw new Error('control_shard_cleanup_quarantine_required');
    const quarantinePayload = parseQuarantinePayload(quarantine.payload_json);
    const tenants = await this.db
      .prepare(
        `SELECT target_key AS tenant_id, payload_json
           FROM control_operation_targets
          WHERE operation_id = ? AND target_kind = 'shard_quarantine_tenant'
          ORDER BY target_key`
      )
      .bind(quarantine.operation_id)
      .all<{ tenant_id: string; payload_json: string }>();
    return {
      operationId: quarantine.operation_id,
      environmentId: quarantine.environment_id,
      shardId: quarantine.shard_id,
      bindingRef: quarantine.binding_ref,
      databaseId: cleanup.provider_database_id,
      denyRegistryGeneration: quarantinePayload.denyRegistryGeneration,
      drainNotBefore: quarantine.drain_not_before ?? 0,
      retryBudgetStartedAt: quarantine.retry_budget_started_at,
      tenants: tenants.results.map((tenant) => ({
        tenantId: tenant.tenant_id,
        minimumRuntimeGeneration: parseQuarantineTenantPayload(tenant.payload_json)
          .minimumRuntimeGeneration,
      })),
    };
  }

  async listPendingBindings(operationId: string): Promise<ShardCleanupBindingTarget[]> {
    const result = await this.db
      .prepare(
        `SELECT operation_id, environment_id, service_name, binding_ref,
                observed_resource_id, status, expected_source_version_id,
                previous_deployment_id, patch_result_version_id,
                patch_result_deployment_id, previous_restore_settings_json
           FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'shard_cleanup_binding'
            AND status <> 'removed'
          ORDER BY service_name, binding_ref`
      )
      .bind(operationId)
      .all<{
        operation_id: string;
        environment_id: string;
        service_name: string | null;
        binding_ref: string | null;
        observed_resource_id: string | null;
        status: ShardCleanupBindingTarget['state'];
        expected_source_version_id: string | null;
        previous_deployment_id: string | null;
        patch_result_version_id: string | null;
        patch_result_deployment_id: string | null;
        previous_restore_settings_json: string | null;
      }>();
    return result.results.map((row) => ({
      operationId: row.operation_id,
      environmentId: row.environment_id,
      workerScriptName: row.service_name ?? '',
      bindingRef: row.binding_ref ?? '',
      databaseId: row.observed_resource_id ?? '',
      state: row.status,
      expectedSourceVersionId: row.expected_source_version_id,
      previousDeploymentId: row.previous_deployment_id,
      patchResultVersionId: row.patch_result_version_id,
      patchResultDeploymentId: row.patch_result_deployment_id,
      previousRestoreSettingsJson: row.previous_restore_settings_json,
    }));
  }

  async markCleanupRunning(operationId: string, now: number): Promise<void> {
    const currentCleanup = await this.db
      .prepare(
        `SELECT payload_json FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'shard_cleanup'
            AND target_key = 'cleanup'`
      )
      .bind(operationId)
      .first<{ payload_json: string }>();
    const parsedCleanup = currentCleanup ? parseCleanupPayload(currentCleanup.payload_json) : null;
    const nextPayload = parsedCleanup
      ? JSON.stringify({
          ...parsedCleanup,
          destructiveGateObservedAt: parsedCleanup.destructiveGateObservedAt ?? now,
        })
      : null;

    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operations SET status = 'running', next_attempt_at = NULL, updated_at = ?
            WHERE operation_id = ? AND status IN ('queued', 'waiting_retry')`
        )
        .bind(now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = CASE
                    WHEN EXISTS (
                      SELECT 1 FROM control_operation_targets binding
                       WHERE binding.operation_id = ?
                         AND binding.target_kind = 'shard_cleanup_binding'
                         AND binding.status <> 'removed'
                    ) THEN 'removing_bindings'
                    ELSE 'deleting_database'
                  END,
                  payload_json = COALESCE(?, payload_json),
                  last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup'
              AND target_key = 'cleanup'
              AND status IN ('approved', 'removing_bindings')`
        )
        .bind(operationId, nextPayload, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?),
                  attempt_count = attempt_count + 1, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'remove_worker_bindings'
              AND status IN ('queued', 'waiting_retry')`
        )
        .bind(now, now, operationId),
    ]);
  }

  async acquireDeploymentLease(input: {
    target: ShardCleanupBindingTarget;
    expectedSourceVersionId: string;
    now: number;
  }): Promise<ShardCleanupDeploymentLease | null> {
    const expiresAt = input.now + 300;
    const changed = await this.db
      .prepare(
        `INSERT INTO control_leases (
           environment_id, lease_kind, lease_key, owner_id, operation_id,
           operation_kind, fencing_token, lease_expires_at, expected_source_version_id,
           mutation_started, checkpoint_json, updated_at
         ) VALUES (?, 'service_deployment', ?, ?, ?, 'cleanup_shard', 1, ?, ?, ?, '{}', ?)
         ON CONFLICT(environment_id, lease_kind, lease_key) DO UPDATE SET
           owner_id = excluded.owner_id,
           operation_id = excluded.operation_id,
           operation_kind = excluded.operation_kind,
           fencing_token = control_leases.fencing_token + 1,
           lease_expires_at = excluded.lease_expires_at,
           expected_source_version_id = CASE
             WHEN control_leases.operation_id = excluded.operation_id
              AND control_leases.mutation_started = 1
             THEN control_leases.expected_source_version_id
             ELSE excluded.expected_source_version_id
           END,
           mutation_started = CASE
             WHEN control_leases.operation_id = excluded.operation_id
             THEN control_leases.mutation_started ELSE 0 END,
           previous_deployment_id = CASE
             WHEN control_leases.operation_id = excluded.operation_id
             THEN control_leases.previous_deployment_id ELSE NULL END,
           patch_result_version_id = CASE
             WHEN control_leases.operation_id = excluded.operation_id
             THEN control_leases.patch_result_version_id ELSE NULL END,
           patch_result_deployment_id = CASE
             WHEN control_leases.operation_id = excluded.operation_id
             THEN control_leases.patch_result_deployment_id ELSE NULL END,
           rollback_verified_at = NULL,
           updated_at = excluded.updated_at
         WHERE control_leases.lease_expires_at <= excluded.updated_at
            OR control_leases.operation_id = excluded.operation_id`
      )
      .bind(
        input.target.environmentId,
        input.target.workerScriptName,
        input.target.operationId,
        input.target.operationId,
        expiresAt,
        input.expectedSourceVersionId,
        input.target.state === 'removing' ? 1 : 0,
        input.now
      )
      .run();
    if ((changed.meta.changes ?? 0) !== 1) return null;
    const row = await this.db
      .prepare(
        `SELECT environment_id, lease_key, operation_id, fencing_token,
                expected_source_version_id, mutation_started
           FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND operation_id = ?`
      )
      .bind(input.target.environmentId, input.target.workerScriptName, input.target.operationId)
      .first<{
        environment_id: string;
        lease_key: string;
        operation_id: string;
        fencing_token: number;
        expected_source_version_id: string | null;
        mutation_started: number;
      }>();
    return row
      ? {
          environmentId: row.environment_id,
          workerScriptName: row.lease_key,
          operationId: row.operation_id,
          fencingToken: row.fencing_token,
          expectedSourceVersionId: row.expected_source_version_id ?? '',
          mutationStarted: row.mutation_started === 1,
        }
      : null;
  }

  async leaseIsCurrent(lease: ShardCleanupDeploymentLease, now: number): Promise<boolean> {
    const row = await this.db
      .prepare(
        `SELECT 1 AS valid FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND operation_id = ?
            AND fencing_token = ?
            AND lease_expires_at > ?`
      )
      .bind(lease.environmentId, lease.workerScriptName, lease.operationId, lease.fencingToken, now)
      .first<{ valid: number }>();
    return row?.valid === 1;
  }

  async releaseDeploymentLease(lease: ShardCleanupDeploymentLease): Promise<void> {
    await this.db
      .prepare(
        `DELETE FROM control_leases
          WHERE environment_id = ?
            AND lease_kind = 'service_deployment'
            AND lease_key = ?
            AND operation_id = ?
            AND fencing_token = ?`
      )
      .bind(lease.environmentId, lease.workerScriptName, lease.operationId, lease.fencingToken)
      .run();
  }

  async recordBindingRemovalStarted(input: {
    target: ShardCleanupBindingTarget;
    lease: ShardCleanupDeploymentLease;
    sourceVersionId: string;
    previousDeploymentId: string;
    previousSettingsJson: string;
    now: number;
  }): Promise<void> {
    const targetKey = `${input.target.workerScriptName}:${input.target.bindingRef}`;
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_leases
              SET mutation_started = 1, previous_deployment_id = ?,
                  rollback_verified_at = NULL, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND operation_id = ?
              AND fencing_token = ?
              AND lease_expires_at > ?
              AND mutation_started = 0`
        )
        .bind(
          input.previousDeploymentId,
          input.now,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.operationId,
          input.lease.fencingToken,
          input.now
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'removing', expected_source_version_id = ?, previous_deployment_id = ?,
                  previous_restore_settings_json = ?, last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup_binding'
              AND target_key = ?
              AND status = 'pending'
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = control_operation_targets.environment_id
                   AND lease.lease_kind = 'service_deployment'
                   AND lease.lease_key = control_operation_targets.service_name
                   AND lease.operation_id = control_operation_targets.operation_id
                   AND lease.fencing_token = ? AND lease.mutation_started = 1
              )`
        )
        .bind(
          input.sourceVersionId,
          input.previousDeploymentId,
          input.previousSettingsJson,
          input.now,
          input.target.operationId,
          targetKey,
          input.lease.fencingToken
        ),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1 || (results[1]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_shard_cleanup_binding_state_stale');
    }
  }

  async markBindingAlreadyAbsent(input: {
    target: ShardCleanupBindingTarget;
    lease: ShardCleanupDeploymentLease;
    versionId: string;
    deploymentId: string;
    currentSettingsJson: string;
    now: number;
  }): Promise<void> {
    const targetKey = `${input.target.workerScriptName}:${input.target.bindingRef}`;
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'removed', expected_source_version_id = ?, previous_deployment_id = ?,
                  patch_result_version_id = ?, patch_result_deployment_id = ?,
                  previous_restore_settings_json = ?, completed_at = ?,
                  last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup_binding'
              AND target_key = ?
              AND status = 'pending'
              AND EXISTS (
                SELECT 1 FROM control_leases lease
                 WHERE lease.environment_id = control_operation_targets.environment_id
                   AND lease.lease_kind = 'service_deployment'
                   AND lease.lease_key = control_operation_targets.service_name
                   AND lease.operation_id = control_operation_targets.operation_id
                   AND lease.fencing_token = ? AND lease.expected_source_version_id = ?
                   AND lease.mutation_started = 0 AND lease.lease_expires_at > ?
              )`
        )
        .bind(
          input.versionId,
          input.deploymentId,
          input.versionId,
          input.deploymentId,
          input.currentSettingsJson,
          input.now,
          input.now,
          input.target.operationId,
          targetKey,
          input.lease.fencingToken,
          input.versionId,
          input.now
        ),
      this.db
        .prepare(
          `DELETE FROM control_service_bindings
            WHERE environment_id = ?
              AND binding_scope = 'service'
              AND service_key = ?
              AND binding_name = ?
              AND observed_provider_resource_id = ?`
        )
        .bind(
          input.target.environmentId,
          input.target.workerScriptName,
          input.target.bindingRef,
          input.target.databaseId
        ),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_shard_cleanup_binding_state_stale');
    }
  }

  async markBindingRemoved(input: {
    target: ShardCleanupBindingTarget;
    lease: ShardCleanupDeploymentLease;
    versionId: string;
    deploymentId: string;
    now: number;
  }): Promise<void> {
    const targetKey = `${input.target.workerScriptName}:${input.target.bindingRef}`;
    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_leases
              SET patch_result_version_id = ?, patch_result_deployment_id = ?, updated_at = ?
            WHERE environment_id = ?
              AND lease_kind = 'service_deployment'
              AND lease_key = ?
              AND operation_id = ?
              AND fencing_token = ?
              AND mutation_started = 1`
        )
        .bind(
          input.versionId,
          input.deploymentId,
          input.now,
          input.lease.environmentId,
          input.lease.workerScriptName,
          input.lease.operationId,
          input.lease.fencingToken
        ),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'removed', patch_result_version_id = ?,
                  patch_result_deployment_id = ?, completed_at = ?,
                  last_error_code = NULL, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup_binding'
              AND target_key = ?
              AND status = 'removing'`
        )
        .bind(
          input.versionId,
          input.deploymentId,
          input.now,
          input.now,
          input.target.operationId,
          targetKey
        ),
      this.db
        .prepare(
          `DELETE FROM control_service_bindings
            WHERE environment_id = ?
              AND binding_scope = 'service'
              AND service_key = ?
              AND binding_name = ?
              AND observed_provider_resource_id = ?`
        )
        .bind(
          input.target.environmentId,
          input.target.workerScriptName,
          input.target.bindingRef,
          input.target.databaseId
        ),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1 || (results[1]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_shard_cleanup_binding_state_stale');
    }
  }

  async markBindingsComplete(operationId: string, now: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'deleting_database', updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup'
              AND target_key = 'cleanup'
              AND status = 'removing_bindings'
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets binding
                 WHERE binding.operation_id = ?
                   AND binding.target_kind = 'shard_cleanup_binding'
                   AND binding.status <> 'removed'
              )`
        )
        .bind(now, operationId, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', completed_at = ?, next_attempt_at = NULL, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'remove_worker_bindings'
              AND status IN ('queued', 'running', 'waiting_retry')
              AND NOT EXISTS (
                SELECT 1 FROM control_operation_targets binding
                 WHERE binding.operation_id = ?
                   AND binding.target_kind = 'shard_cleanup_binding'
                   AND binding.status <> 'removed'
              )`
        )
        .bind(now, now, operationId, operationId),
    ]);
  }

  async markDatabaseDeletionStarted(operationId: string, now: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_tenant_shards
              SET updated_at = ?
            WHERE shard_id = (
              SELECT subject_id FROM control_operation_targets
               WHERE operation_id = ? AND target_kind = 'shard_cleanup' AND target_key = 'cleanup'
            )
              AND status IN ('failed', 'retired', 'quarantined')`
        )
        .bind(now, operationId),
      this.db
        .prepare(
          `UPDATE control_resources
              SET desired_state = 'absent', provisioning_state = 'deleting', updated_at = ?
            WHERE resource_id = (
              SELECT shard.desired_resource_id
                FROM control_tenant_shards shard
                JOIN control_operation_targets cleanup
                  ON cleanup.subject_id = shard.shard_id
                 AND cleanup.environment_id = shard.environment_id
               WHERE cleanup.operation_id = ?
                 AND cleanup.target_kind = 'shard_cleanup'
                 AND cleanup.target_key = 'cleanup'
            )
              AND resource_class = 'managed'
              AND provisioning_state NOT IN ('deleting', 'deleted')`
        )
        .bind(now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?),
                  attempt_count = attempt_count + 1, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND target_key = 'delete_d1'
              AND status IN ('queued', 'waiting_retry')`
        )
        .bind(now, now, operationId),
    ]);
  }

  async markDatabaseDeleteRequested(operationId: string, now: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'verifying_absence', updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup'
              AND target_key = 'cleanup'
              AND status = 'deleting_database'`
        )
        .bind(now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', completed_at = ?, next_attempt_at = NULL, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step' AND target_key = 'delete_d1'
              AND status = 'running'`
        )
        .bind(now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?),
                  attempt_count = attempt_count + 1, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND target_key = 'verify_provider_absence'
              AND status IN ('queued', 'waiting_retry')`
        )
        .bind(now, now, operationId),
    ]);
  }

  async markCleanupSucceeded(operationId: string, now: number): Promise<void> {
    const removedCountRow = await this.db
      .prepare(
        `SELECT COUNT(*) AS count FROM control_operation_targets
          WHERE operation_id = ?
            AND target_kind = 'shard_cleanup_binding'
            AND status = 'removed'`
      )
      .bind(operationId)
      .first<{ count: number }>();
    const bindingsRemoved = Number(removedCountRow?.count ?? 0);

    const results = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'completed', last_error_code = NULL, completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup'
              AND target_key = 'cleanup'
              AND status = 'verifying_absence'`
        )
        .bind(now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_resources
              SET provisioning_state = 'deleted', observed_state = 'missing',
                  observed_at = ?, updated_at = ?
            WHERE resource_id = (
              SELECT shard.desired_resource_id
                FROM control_tenant_shards shard
                JOIN control_operation_targets cleanup
                  ON cleanup.subject_id = shard.shard_id
                 AND cleanup.environment_id = shard.environment_id
               WHERE cleanup.operation_id = ?
                 AND cleanup.target_kind = 'shard_cleanup'
                 AND cleanup.target_key = 'cleanup'
            )
              AND resource_class = 'managed'
              AND desired_state = 'absent'
              AND provisioning_state = 'deleting'`
        )
        .bind(now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_tenant_shards
              SET updated_at = ?
            WHERE shard_id = (
              SELECT subject_id FROM control_operation_targets
               WHERE operation_id = ? AND target_kind = 'shard_cleanup' AND target_key = 'cleanup'
            )`
        )
        .bind(now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'running', started_at = COALESCE(started_at, ?), updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND status IN ('queued', 'waiting_retry')`
        )
        .bind(now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', next_attempt_at = NULL,
                  started_at = COALESCE(started_at, ?), completed_at = COALESCE(completed_at, ?),
                  attempt_count = CASE WHEN attempt_count >= 1 THEN attempt_count ELSE 1 END,
                  updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND status IN ('queued', 'running', 'waiting_retry')`
        )
        .bind(now, now, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'succeeded', next_attempt_at = NULL, last_error_code = NULL,
                  completed_at = ?, updated_at = ?
            WHERE operation_id = ? AND status IN ('running', 'waiting_retry')`
        )
        .bind(now, now, operationId),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, environment_id, operation_id,
                  'control.shard.cleanup.succeeded', 'reconciler', 'd1', subject_id,
                  'succeeded', ?, ?
             FROM control_operation_targets
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup'
              AND target_key = 'cleanup'
              AND status = 'completed'
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit:${operationId}:cleanup-succeeded`,
          JSON.stringify({ bindings_removed: bindingsRemoved }),
          now,
          operationId
        ),
    ]);
    if ((results[0]?.meta.changes ?? 0) !== 1 || (results[1]?.meta.changes ?? 0) !== 1) {
      throw new Error('control_shard_cleanup_completion_conflict');
    }
  }

  async markCleanupWaiting(
    operationId: string,
    errorCode: string,
    nextAttemptAt: number,
    now: number
  ): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup'
              AND target_key = 'cleanup'
              AND status NOT IN ('completed', 'succeeded')`
        )
        .bind(errorCode, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'waiting_retry', next_attempt_at = ?, last_error_code = ?, updated_at = ?
            WHERE operation_id = ? AND status IN ('running', 'waiting_retry')`
        )
        .bind(nextAttemptAt, errorCode, now, operationId),
    ]);
  }

  async markCleanupBlocked(operationId: string, errorCode: string, now: number): Promise<void> {
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup'
              AND target_key = 'cleanup'
              AND status NOT IN ('completed', 'succeeded')`
        )
        .bind(errorCode, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', last_error_code = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'shard_cleanup_binding'
              AND status IN ('pending', 'removing')`
        )
        .bind(errorCode, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operations
              SET status = 'blocked', next_attempt_at = NULL, last_error_code = ?, updated_at = ?
            WHERE operation_id = ? AND status IN ('queued', 'running', 'waiting_retry')`
        )
        .bind(errorCode, now, operationId),
      this.db
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'blocked', next_attempt_at = NULL,
                  last_error_code = ?, updated_at = ?
            WHERE operation_id = ? AND target_kind = 'step'
              AND status IN ('queued', 'running', 'waiting_retry')`
        )
        .bind(errorCode, now, operationId),
    ]);
  }
}
