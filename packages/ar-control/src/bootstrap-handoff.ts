import {
  AUTHRIM_MIGRATION_HISTORY_SQL,
  CloudflareControlApiError,
  buildReadShardMetadataQuery,
  calculateControlBootstrapOwnershipFingerprint,
  digestCloudflareWorkerSettings,
  parseShardMetadataCoordinationRow,
  type CloudflareD1Database,
  type CloudflareD1Query,
  type CloudflareD1QueryResult,
  type CloudflareWorkerDeployment,
  type CloudflareWorkerSettings,
  type ControlBootstrapOwnershipResource,
  type ControlBootstrapResourceRole,
} from '@authrim/ar-lib-core/control-plane';

const MAX_PENDING_HANDOFFS = 5;
const MAX_WORKERS_PER_RECONCILE = 2;
const PROVIDER_READ_CONCURRENCY = 2;
const VERIFICATION_FRESHNESS_SECONDS = 10 * 60;
const SHA256 = /^[0-9a-f]{64}$/u;
const SAFE_ERROR = /^control_bootstrap_[a-z0-9_]{1,96}$/u;
const TRANSIENT_NOT_READY_ERROR = 'control_bootstrap_not_ready';
const EXPECTED_STREAMS = ['core-d1', 'pii-d1', 'lookup-d1'] as const;

export interface BootstrapHandoff {
  environmentId: string;
  environmentName: string;
  ownershipFingerprint: string;
  releaseManifestDigest: string;
  observedDeploymentId: string | null;
  observedVersionId: string | null;
}

export interface BootstrapMigrationFile {
  path: string;
  checksum: string;
}

export interface BootstrapResource extends ControlBootstrapOwnershipResource {
  desiredResourceScope: string;
  desiredTenantId: string | null;
  provisioningState: string;
  observedState: string;
  observedOwnershipFingerprint: string | null;
  desiredObservedResourceId: string | null;
  observedResourceId: string;
  desiredSpecJson: string;
  migrationState: string | null;
  migrationStreamId: string | null;
  migrationReleaseId: string | null;
  migrationManifestDigest: string | null;
  migrationExpectedFileCount: number | null;
  migrationAppliedFileCount: number | null;
  shardStatus: string | null;
  capacityHealthStatus: string | null;
  lookupStatus: string | null;
  allocationScope: string | null;
  ownerTenantId: string | null;
  assignmentCount: number;
  assignmentTenantId: string | null;
  assignmentState: string | null;
  placementIsolationPolicy: string | null;
  placementPolicyState: string | null;
}

export interface BootstrapWorkerEvidence {
  workerScriptName: string;
  expectedDeploymentId: string | null;
  expectedVersionId: string | null;
  expectedSettingsDigest: string | null;
  observedSettingsDigest: string | null;
  observedAt: number | null;
  verificationState: string;
  requiredDataRoles: ControlBootstrapResourceRole[];
}

export interface BootstrapReleaseStream {
  streamId: string;
  releaseId: string;
  manifestDigest: string;
  state: 'active' | 'retired';
}

export interface BootstrapWorkerObservation {
  workerScriptName: string;
  settingsDigest: string;
}

export interface BootstrapHandoffRepository {
  listPending(limit: number): Promise<BootstrapHandoff[]>;
  listResources(environmentId: string): Promise<BootstrapResource[]>;
  listWorkers(environmentId: string): Promise<BootstrapWorkerEvidence[]>;
  listPinnedReleaseStreams(
    environmentId: string,
    manifestDigest: string
  ): Promise<BootstrapReleaseStream[]>;
  accept(
    handoff: BootstrapHandoff,
    observations: readonly BootstrapWorkerObservation[],
    now: number
  ): Promise<void>;
  recordWorkerObservations(
    handoff: BootstrapHandoff,
    observations: readonly BootstrapWorkerObservation[],
    now: number
  ): Promise<void>;
  block(handoff: BootstrapHandoff, errorCode: string, now: number): Promise<void>;
}

export interface BootstrapHandoffApi {
  getD1Database(this: void, databaseId: string): Promise<CloudflareD1Database>;
  queryD1Batch(
    this: void,
    databaseId: string,
    queries: readonly CloudflareD1Query[]
  ): Promise<CloudflareD1QueryResult[]>;
  getWorkerSettings(this: void, scriptName: string): Promise<CloudflareWorkerSettings>;
  listWorkerDeployments(this: void, scriptName: string): Promise<CloudflareWorkerDeployment[]>;
}

interface BootstrapDesiredSpec {
  bootstrap: true;
  bootstrap_role: ControlBootstrapResourceRole;
  migration_stream_id: string;
  release_id: string;
  manifest_digest: string;
  migration_files: BootstrapMigrationFile[];
  data_role?: ControlBootstrapResourceRole;
  allocation_scope?: 'shared_pool' | 'tenant_exclusive';
  owner_tenant_id?: string;
}

interface MigrationHistoryRow {
  filename?: unknown;
  checksum?: unknown;
}

function safeLimit(limit: number): number {
  if (!Number.isFinite(limit)) throw new Error('control_bootstrap_limit_invalid');
  return Math.max(1, Math.min(Math.floor(limit), MAX_PENDING_HANDOFFS));
}

function permanentError(error: unknown): boolean {
  if (error instanceof CloudflareControlApiError) {
    // Secret-triggered Control Worker versions can become active before the newly
    // registered child token is accepted by every provider endpoint. Keep 401/403
    // retryable during the initial handoff; Setup's bounded handoff wait will still
    // surface a timeout when the capability is genuinely missing.
    return (
      error.status >= 400 &&
      error.status < 500 &&
      error.status !== 401 &&
      error.status !== 403 &&
      error.status !== 408 &&
      error.status !== 429
    );
  }
  return (
    error instanceof Error &&
    error.message !== TRANSIENT_NOT_READY_ERROR &&
    SAFE_ERROR.test(error.message)
  );
}

function errorCode(error: unknown): string {
  if (error instanceof Error && SAFE_ERROR.test(error.message)) return error.message;
  if (
    error instanceof CloudflareControlApiError &&
    (error.status === 401 || error.status === 403)
  ) {
    return 'control_bootstrap_provider_capability_rejected';
  }
  if (error instanceof CloudflareControlApiError && error.status >= 400 && error.status < 500) {
    return 'control_bootstrap_provider_request_rejected';
  }
  return 'control_bootstrap_verification_failed';
}

function parseDesiredSpec(resource: BootstrapResource): BootstrapDesiredSpec {
  let value: unknown;
  try {
    value = JSON.parse(resource.desiredSpecJson);
  } catch {
    throw new Error('control_bootstrap_desired_spec_invalid');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('control_bootstrap_desired_spec_invalid');
  }
  const record = value as Record<string, unknown>;
  const files = record.migration_files;
  if (
    record.bootstrap !== true ||
    !resource.migrationStreamId ||
    !resource.migrationReleaseId ||
    record.bootstrap_role !== resource.role ||
    record.migration_stream_id !== resource.migrationStreamId ||
    record.release_id !== resource.migrationReleaseId ||
    record.manifest_digest !== resource.manifestDigest ||
    !Array.isArray(files) ||
    files.length === 0
  ) {
    throw new Error('control_bootstrap_desired_spec_invalid');
  }
  if (resource.role === 'lookup') {
    if (
      record.data_role !== 'lookup' ||
      record.allocation_scope !== undefined ||
      record.owner_tenant_id !== undefined
    ) {
      throw new Error('control_bootstrap_desired_spec_invalid');
    }
  } else {
    const tenantExclusive = record.allocation_scope === 'tenant_exclusive';
    const sharedPool = record.allocation_scope === 'shared_pool';
    if (
      record.data_role !== resource.role ||
      (!tenantExclusive && !sharedPool) ||
      (tenantExclusive &&
        (resource.desiredResourceScope !== 'tenant' ||
          typeof resource.desiredTenantId !== 'string' ||
          resource.desiredTenantId.length === 0 ||
          typeof record.owner_tenant_id !== 'string' ||
          record.owner_tenant_id.length === 0 ||
          record.owner_tenant_id !== resource.desiredTenantId)) ||
      (sharedPool &&
        (resource.desiredResourceScope !== 'platform' ||
          resource.desiredTenantId !== null ||
          record.owner_tenant_id !== undefined))
    ) {
      throw new Error('control_bootstrap_desired_spec_invalid');
    }
  }
  const seen = new Set<string>();
  const migrationFiles = files.map((candidate) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
      throw new Error('control_bootstrap_migration_files_invalid');
    }
    const file = candidate as Record<string, unknown>;
    if (
      typeof file.path !== 'string' ||
      file.path.length === 0 ||
      file.path.length > 255 ||
      typeof file.checksum !== 'string' ||
      !SHA256.test(file.checksum) ||
      seen.has(file.path)
    ) {
      throw new Error('control_bootstrap_migration_files_invalid');
    }
    seen.add(file.path);
    return { path: file.path, checksum: file.checksum };
  });
  return {
    bootstrap: true,
    bootstrap_role: resource.role,
    migration_stream_id: resource.migrationStreamId,
    release_id: resource.migrationReleaseId,
    manifest_digest: resource.manifestDigest,
    migration_files: migrationFiles,
    data_role: record.data_role as ControlBootstrapResourceRole,
    allocation_scope: record.allocation_scope as 'shared_pool' | 'tenant_exclusive' | undefined,
    owner_tenant_id:
      typeof record.owner_tenant_id === 'string' ? record.owner_tenant_id : undefined,
  };
}

function activeDeployment(deployments: readonly CloudflareWorkerDeployment[]): {
  deploymentId: string;
  versionId: string;
} {
  const active = deployments
    .map((deployment) => {
      const version =
        deployment.versions.length === 1 && deployment.versions[0]?.percentage === 100
          ? deployment.versions[0]
          : null;
      const createdAt = Date.parse(deployment.created_on);
      if (!deployment.id || !version?.version_id || !Number.isFinite(createdAt)) return null;
      return {
        deploymentId: deployment.id,
        versionId: version.version_id,
        createdAt,
      };
    })
    .filter((candidate): candidate is NonNullable<typeof candidate> => candidate !== null)
    .sort(
      (left, right) =>
        right.createdAt - left.createdAt || right.deploymentId.localeCompare(left.deploymentId)
    );
  if (!active[0]) throw new Error('control_bootstrap_worker_deployment_missing');
  if (active[1]?.createdAt === active[0].createdAt) {
    throw new Error('control_bootstrap_worker_deployment_ambiguous');
  }
  return active[0];
}

function verifyMigrationHistory(
  query: CloudflareD1QueryResult | undefined,
  files: readonly BootstrapMigrationFile[]
): void {
  if (query?.success !== true || !Array.isArray(query.results)) {
    throw new Error('control_bootstrap_migration_history_invalid');
  }
  const actual = query.results as MigrationHistoryRow[];
  if (actual.length !== files.length) {
    throw new Error('control_bootstrap_migration_history_mismatch');
  }
  const expectedByPath = new Map(files.map((file) => [file.path, file.checksum]));
  for (const row of actual) {
    if (
      typeof row.filename !== 'string' ||
      typeof row.checksum !== 'string' ||
      expectedByPath.get(row.filename) !== row.checksum
    ) {
      throw new Error('control_bootstrap_migration_history_mismatch');
    }
    expectedByPath.delete(row.filename);
  }
  if (expectedByPath.size !== 0) {
    throw new Error('control_bootstrap_migration_history_mismatch');
  }
}

function verifyShardSentinel(
  query: CloudflareD1QueryResult | undefined,
  resource: BootstrapResource,
  spec: BootstrapDesiredSpec,
  consolidated: boolean
): void {
  const row = query?.results?.[0];
  if (query?.success !== true || !row || typeof row !== 'object' || Array.isArray(row)) {
    throw new Error('control_bootstrap_migration_sentinel_invalid');
  }
  const recordRow = row as Record<string, unknown>;
  const value = consolidated
    ? (parseShardMetadataCoordinationRow(
        recordRow as Parameters<typeof parseShardMetadataCoordinationRow>[0]
      ) as unknown as Record<string, unknown> | null)
    : recordRow;
  if (!value) {
    throw new Error('control_bootstrap_migration_sentinel_invalid');
  }
  if (
    value.binding_ref !== resource.bindingRef ||
    value.data_role !== resource.role ||
    value.residency_partition !== 'default' ||
    value.migration_generation !== 1 ||
    value.release_id !== spec.release_id ||
    value.manifest_digest !== spec.manifest_digest ||
    value.expected_file_count !== spec.migration_files.length ||
    value.last_filename !== spec.migration_files.at(-1)?.path
  ) {
    throw new Error('control_bootstrap_migration_sentinel_mismatch');
  }
}

function d1BindingDatabaseId(binding: Record<string, unknown>): string | null {
  const value = binding.database_id ?? binding.id;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

async function mapWithConcurrency<T, R>(
  values: readonly T[],
  concurrency: number,
  operation: (value: T) => Promise<R>
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const workers = Array.from(
    { length: Math.min(Math.max(1, concurrency), values.length) },
    async () => {
      while (nextIndex < values.length) {
        const index = nextIndex;
        nextIndex += 1;
        results[index] = await operation(values[index]);
      }
    }
  );
  await Promise.all(workers);
  return results;
}

export class BootstrapHandoffVerifier {
  constructor(
    private readonly repository: BootstrapHandoffRepository,
    private readonly api: BootstrapHandoffApi,
    private readonly now: () => number
  ) {}

  async reconcile(limit = MAX_PENDING_HANDOFFS): Promise<{
    attempted: number;
    accepted: number;
    blocked: number;
    retrying: number;
  }> {
    const handoffs = await this.repository.listPending(safeLimit(limit));
    let accepted = 0;
    let blocked = 0;
    let retrying = 0;
    for (const handoff of handoffs) {
      try {
        const verification = await this.verify(handoff);
        if (verification.remainingWorkerCount > verification.observations.length) {
          await this.repository.recordWorkerObservations(
            handoff,
            verification.observations,
            this.now()
          );
          retrying += 1;
        } else {
          await this.repository.accept(handoff, verification.observations, this.now());
          accepted += 1;
        }
      } catch (error) {
        if (permanentError(error)) {
          await this.repository.block(handoff, errorCode(error), this.now());
          blocked += 1;
        } else {
          retrying += 1;
        }
      }
    }
    return { attempted: handoffs.length, accepted, blocked, retrying };
  }

  private async verify(handoff: BootstrapHandoff): Promise<{
    observations: BootstrapWorkerObservation[];
    remainingWorkerCount: number;
  }> {
    if (
      !SHA256.test(handoff.ownershipFingerprint) ||
      !SHA256.test(handoff.releaseManifestDigest) ||
      !handoff.observedDeploymentId ||
      !handoff.observedVersionId
    ) {
      throw new Error('control_bootstrap_handoff_record_invalid');
    }
    const [resources, workers, streams] = await Promise.all([
      this.repository.listResources(handoff.environmentId),
      this.repository.listWorkers(handoff.environmentId),
      this.repository.listPinnedReleaseStreams(
        handoff.environmentId,
        handoff.releaseManifestDigest
      ),
    ]);
    if (
      streams.length !== EXPECTED_STREAMS.length ||
      EXPECTED_STREAMS.some((streamId) => {
        const pinnedReleaseIds = new Set(
          resources
            .filter((resource) => resource.migrationStreamId === streamId)
            .map((resource) => resource.migrationReleaseId)
        );
        return (
          pinnedReleaseIds.size !== 1 ||
          !streams.some(
            (stream) =>
              stream.streamId === streamId &&
              stream.releaseId === [...pinnedReleaseIds][0] &&
              stream.manifestDigest === handoff.releaseManifestDigest &&
              (stream.state === 'active' || stream.state === 'retired')
          )
        );
      })
    ) {
      throw new Error('control_bootstrap_release_catalog_mismatch');
    }

    let fingerprint: string;
    try {
      fingerprint = await calculateControlBootstrapOwnershipFingerprint(resources);
    } catch {
      throw new Error('control_bootstrap_resource_set_incomplete');
    }
    if (fingerprint !== handoff.ownershipFingerprint) {
      throw new Error('control_bootstrap_ownership_fingerprint_mismatch');
    }
    if (workers.length === 0) throw new Error('control_bootstrap_worker_evidence_missing');
    const controlWorker = workers.find(
      (worker) => worker.workerScriptName === `${handoff.environmentName}-ar-control`
    );
    if (
      !controlWorker ||
      controlWorker.expectedDeploymentId !== handoff.observedDeploymentId ||
      controlWorker.expectedVersionId !== handoff.observedVersionId
    ) {
      throw new Error('control_bootstrap_control_deployment_mismatch');
    }

    for (const worker of workers) {
      if (
        !worker.expectedDeploymentId ||
        !worker.expectedVersionId ||
        !worker.expectedSettingsDigest ||
        !SHA256.test(worker.expectedSettingsDigest)
      ) {
        throw new Error('control_bootstrap_worker_evidence_missing');
      }
      if (
        worker.verificationState !== 'pending' &&
        !(
          worker.verificationState === 'verified' &&
          worker.observedSettingsDigest === worker.expectedSettingsDigest &&
          Number.isSafeInteger(worker.observedAt) &&
          (worker.observedAt ?? 0) > 0
        )
      ) {
        throw new Error('control_bootstrap_worker_evidence_invalid');
      }
    }
    const verificationNow = this.now();
    const requiresVerification = (worker: BootstrapWorkerEvidence): boolean =>
      worker.verificationState === 'pending' ||
      (worker.observedAt ?? 0) < verificationNow - VERIFICATION_FRESHNESS_SECONDS;
    const hasFreshVerifiedWorkerEvidence = workers.some(
      (worker) => worker.verificationState === 'verified' && !requiresVerification(worker)
    );
    const resourceByRole = new Map(resources.map((resource) => [resource.role, resource]));
    await mapWithConcurrency(resources, PROVIDER_READ_CONCURRENCY, (resource) =>
      this.verifyResource(resource, handoff.releaseManifestDigest, !hasFreshVerifiedWorkerEvidence)
    );
    const pendingWorkers = workers.filter(requiresVerification).slice(0, MAX_WORKERS_PER_RECONCILE);
    const observations = await mapWithConcurrency(
      pendingWorkers,
      PROVIDER_READ_CONCURRENCY,
      async (worker): Promise<BootstrapWorkerObservation> => {
        const [settings, deployments] = await Promise.all([
          this.api.getWorkerSettings(worker.workerScriptName),
          this.api.listWorkerDeployments(worker.workerScriptName),
        ]);
        const active = activeDeployment(deployments);
        if (
          active.deploymentId !== worker.expectedDeploymentId ||
          active.versionId !== worker.expectedVersionId
        ) {
          throw new Error('control_bootstrap_worker_deployment_mismatch');
        }
        let settingsDigest: string;
        try {
          settingsDigest = await digestCloudflareWorkerSettings(settings);
        } catch {
          throw new Error('control_bootstrap_worker_settings_invalid');
        }
        if (settingsDigest !== worker.expectedSettingsDigest) {
          throw new Error('control_bootstrap_worker_settings_mismatch');
        }
        const bindings = Array.isArray(settings.bindings) ? settings.bindings : [];
        for (const role of worker.requiredDataRoles) {
          const resource = resourceByRole.get(role);
          if (!resource) throw new Error('control_bootstrap_resource_set_incomplete');
          const binding = bindings.find((candidate) => candidate.name === resource.bindingRef);
          if (
            !binding ||
            binding.type !== 'd1' ||
            d1BindingDatabaseId(binding) !== resource.providerDatabaseId
          ) {
            throw new Error('control_bootstrap_worker_binding_mismatch');
          }
        }
        return { workerScriptName: worker.workerScriptName, settingsDigest };
      }
    );
    return {
      observations,
      remainingWorkerCount: workers.filter(requiresVerification).length,
    };
  }

  private async verifyResource(
    resource: BootstrapResource,
    manifestDigest: string,
    verifyProvider: boolean
  ): Promise<void> {
    const spec = parseDesiredSpec(resource);
    if (
      resource.manifestDigest !== manifestDigest ||
      resource.migrationManifestDigest !== manifestDigest ||
      resource.provisioningState !== 'ready' ||
      resource.observedState !== 'present' ||
      resource.desiredObservedResourceId !== resource.observedResourceId ||
      resource.observedOwnershipFingerprint !== resource.ownershipFingerprint ||
      resource.migrationState !== 'ready' ||
      resource.migrationExpectedFileCount !== spec.migration_files.length ||
      resource.migrationAppliedFileCount !== spec.migration_files.length
    ) {
      throw new Error('control_bootstrap_resource_state_mismatch');
    }
    if (resource.role === 'lookup') {
      if (
        resource.lookupStatus !== 'ready' ||
        resource.desiredResourceScope !== 'platform' ||
        resource.desiredTenantId !== null ||
        resource.allocationScope !== null ||
        resource.ownerTenantId !== null ||
        resource.assignmentCount !== 0 ||
        resource.assignmentTenantId !== null ||
        resource.assignmentState !== null ||
        resource.placementIsolationPolicy !== null ||
        resource.placementPolicyState !== null
      ) {
        throw new Error('control_bootstrap_resource_state_mismatch');
      }
    } else {
      const tenantExclusive = resource.allocationScope === 'tenant_exclusive';
      const sharedPool = resource.allocationScope === 'shared_pool';
      const assignmentIsActive =
        resource.assignmentCount === 1 &&
        typeof resource.assignmentTenantId === 'string' &&
        resource.assignmentTenantId.length > 0 &&
        resource.assignmentState === 'active' &&
        resource.placementIsolationPolicy === resource.allocationScope &&
        resource.placementPolicyState === 'active';
      if (
        !assignmentIsActive ||
        (!tenantExclusive && !sharedPool) ||
        (tenantExclusive &&
          (resource.desiredResourceScope !== 'tenant' ||
            !resource.desiredTenantId ||
            resource.ownerTenantId !== resource.desiredTenantId ||
            resource.assignmentTenantId !== resource.desiredTenantId)) ||
        (sharedPool &&
          (resource.desiredResourceScope !== 'platform' ||
            resource.desiredTenantId !== null ||
            resource.ownerTenantId !== null))
      ) {
        throw new Error('control_bootstrap_resource_scope_mismatch');
      }
      if (resource.shardStatus === 'ready' && resource.capacityHealthStatus === null) {
        throw new Error(TRANSIENT_NOT_READY_ERROR);
      }
      if (resource.shardStatus !== 'active' || resource.capacityHealthStatus !== 'healthy') {
        throw new Error('control_bootstrap_resource_state_mismatch');
      }
    }

    if (!verifyProvider) return;

    const actual = await this.api.getD1Database(resource.providerDatabaseId);
    if (actual.uuid !== resource.providerDatabaseId || actual.name !== resource.providerName) {
      throw new Error('control_bootstrap_d1_actual_mismatch');
    }
    const queries: CloudflareD1Query[] = [{ sql: AUTHRIM_MIGRATION_HISTORY_SQL }];
    const shardReadQuery =
      resource.role !== 'lookup' ? buildReadShardMetadataQuery(resource.role) : null;
    if (shardReadQuery) {
      queries.push({
        sql: shardReadQuery.sql,
        ...(shardReadQuery.params.length > 0 ? { params: [...shardReadQuery.params] } : {}),
      });
    }
    const results = await this.api.queryD1Batch(resource.providerDatabaseId, queries);
    verifyMigrationHistory(results[0], spec.migration_files);
    if (shardReadQuery) {
      verifyShardSentinel(results[1], resource, spec, shardReadQuery.consolidated);
    }
  }
}

interface HandoffEnvironmentRow {
  environment_id: string;
  environment_name: string;
  lifecycle_state: string;
  bootstrap_handoff_state: string;
  bootstrap_handoff_json: string;
  bootstrap_service_evidence_json: string;
}

interface StoredBootstrapHandoffPayload {
  ownershipFingerprint?: string;
  releaseManifestDigest?: string;
  observedDeploymentId?: string | null;
  observedVersionId?: string | null;
  verificationErrorCode?: string | null;
  verifiedAt?: number | null;
  acceptedAt?: number | null;
  updatedAt?: number;
}

interface StoredBootstrapServiceEvidenceEntry {
  expectedDeploymentId?: string | null;
  expectedVersionId?: string | null;
  expectedSettingsDigest?: string | null;
  observedDeploymentId?: string | null;
  observedVersionId?: string | null;
  observedSettingsDigest?: string | null;
  state?: string;
  verificationErrorCode?: string | null;
  observedAt?: number | null;
  updatedAt?: number;
}

interface ResourceRow {
  resource_id: string;
  provider_resource_id: string | null;
  provider_name: string | null;
  ownership_fingerprint: string | null;
  binding_ref: string | null;
  desired_spec_json: string;
  resource_scope: string;
  tenant_id: string | null;
  provisioning_state: string;
  observed_state: string | null;
  observed_resource_id: string | null;
  migration_state: string | null;
  migration_stream_id: string | null;
  migration_release_id: string | null;
  migration_manifest_digest: string | null;
  migration_expected_file_count: number | null;
  migration_applied_file_count: number | null;
  shard_status: string | null;
  capacity_initialized: number | null;
  capacity_health_status: string | null;
  lookup_shard_id: string | null;
  lookup_status: string | null;
  isolation_mode: string | null;
  owner_tenant_id: string | null;
  assignment_count: number | string;
  assignment_tenant_id: string | null;
  assignment_state: string | null;
  placement_isolation_policy: string | null;
  placement_policy_state: string | null;
}

interface ServiceInventoryRow {
  service_name: string;
  requires_tenant_core_default: number;
  requires_tenant_core_users: number;
  requires_tenant_pii: number;
  requires_lookup: number;
}

function parseHandoffPayload(raw: string): StoredBootstrapHandoffPayload {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Fall through to empty payload; caller validates required fields.
  }
  return {};
}

function parseServiceEvidenceMap(raw: string): Record<string, StoredBootstrapServiceEvidenceEntry> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const result: Record<string, StoredBootstrapServiceEvidenceEntry> = {};
      for (const [serviceName, value] of Object.entries(parsed as Record<string, unknown>)) {
        if (value && typeof value === 'object' && !Array.isArray(value)) {
          result[serviceName] = value;
        }
      }
      return result;
    }
  } catch {
    // Fall through to empty map.
  }
  return {};
}

function mapIsolationModeToAllocationScope(isolationMode: string | null): string | null {
  if (isolationMode === 'dedicated_tenant') return 'tenant_exclusive';
  if (isolationMode === 'shared_pool') return 'shared_pool';
  return null;
}

interface BootstrapD1Result<T = unknown> {
  results: T[];
  meta: { changes?: number };
}

interface BootstrapD1PreparedStatement {
  bind(...values: unknown[]): BootstrapD1PreparedStatement;
  all<T>(): Promise<BootstrapD1Result<T>>;
}

interface BootstrapD1Database {
  prepare(query: string): BootstrapD1PreparedStatement;
  batch<T = unknown>(
    statements: readonly BootstrapD1PreparedStatement[]
  ): Promise<BootstrapD1Result<T>[]>;
}

export class D1BootstrapHandoffRepository implements BootstrapHandoffRepository {
  constructor(private readonly db: BootstrapD1Database) {}

  async listPending(limit: number): Promise<BootstrapHandoff[]> {
    const rows = await this.db
      .prepare(
        `SELECT environment_id, environment_name, lifecycle_state,
                bootstrap_handoff_state, bootstrap_handoff_json,
                bootstrap_service_evidence_json
           FROM control_environments
          WHERE bootstrap_handoff_state = 'pending_verification'
          ORDER BY updated_at, environment_id
          LIMIT ?`
      )
      .bind(safeLimit(limit))
      .all<HandoffEnvironmentRow>();
    return rows.results.map((row) => {
      const payload = parseHandoffPayload(row.bootstrap_handoff_json);
      return {
        environmentId: row.environment_id,
        environmentName: row.environment_name,
        ownershipFingerprint:
          typeof payload.ownershipFingerprint === 'string' ? payload.ownershipFingerprint : '',
        releaseManifestDigest:
          typeof payload.releaseManifestDigest === 'string' ? payload.releaseManifestDigest : '',
        observedDeploymentId:
          typeof payload.observedDeploymentId === 'string' ? payload.observedDeploymentId : null,
        observedVersionId:
          typeof payload.observedVersionId === 'string' ? payload.observedVersionId : null,
      };
    });
  }

  async listResources(environmentId: string): Promise<BootstrapResource[]> {
    const rows = await this.db
      .prepare(
        `SELECT res.resource_id,
                res.provider_resource_id,
                res.provider_name,
                res.ownership_fingerprint,
                COALESCE(shard.binding_ref, lookup.binding_ref) AS binding_ref,
                res.desired_spec_json,
                res.resource_scope,
                res.tenant_id,
                res.provisioning_state,
                res.observed_state,
                res.observed_resource_id,
                res.migration_state,
                res.migration_stream_id,
                res.migration_release_id,
                res.migration_manifest_digest,
                res.migration_expected_file_count,
                res.migration_applied_file_count,
                shard.status AS shard_status,
                shard.capacity_initialized,
                shard.health_status AS capacity_health_status,
                lookup.lookup_shard_id,
                lookup.status AS lookup_status,
                shard.isolation_mode,
                shard.owner_tenant_id,
                (SELECT COUNT(*) FROM control_tenant_shard_assignments assignment
                  WHERE assignment.environment_id = res.environment_id
                    AND assignment.record_kind = 'shard_assignment'
                    AND assignment.shard_id = shard.shard_id) AS assignment_count,
                (SELECT MIN(assignment.tenant_id) FROM control_tenant_shard_assignments assignment
                  WHERE assignment.environment_id = res.environment_id
                    AND assignment.record_kind = 'shard_assignment'
                    AND assignment.shard_id = shard.shard_id) AS assignment_tenant_id,
                (SELECT MIN(assignment.state)
                   FROM control_tenant_shard_assignments assignment
                  WHERE assignment.environment_id = res.environment_id
                    AND assignment.record_kind = 'shard_assignment'
                    AND assignment.shard_id = shard.shard_id) AS assignment_state,
                policy.isolation_policy AS placement_isolation_policy,
                policy.state AS placement_policy_state
           FROM control_resources res
           LEFT JOIN control_tenant_shards shard
             ON shard.desired_resource_id = res.resource_id
            AND shard.environment_id = res.environment_id
           LEFT JOIN control_tenant_shard_assignments policy
             ON policy.environment_id = shard.environment_id
            AND policy.record_kind = 'placement_policy'
            AND policy.tenant_id = COALESCE(shard.owner_tenant_id, (
                  SELECT MIN(assignment.tenant_id)
                    FROM control_tenant_shard_assignments assignment
                   WHERE assignment.environment_id = res.environment_id
                     AND assignment.record_kind = 'shard_assignment'
                     AND assignment.shard_id = shard.shard_id
                ))
           LEFT JOIN control_lookup_shards lookup
             ON lookup.desired_resource_id = res.resource_id
            AND lookup.environment_id = res.environment_id
          WHERE res.environment_id = ?
            AND res.resource_class = 'managed'
            AND res.resource_kind IN ('d1', 'relational_db')
            AND res.observed_state IS NOT NULL`
      )
      .bind(environmentId)
      .all<ResourceRow>();
    const resources: BootstrapResource[] = [];
    for (const row of rows.results) {
      let parsedSpec: Record<string, unknown> | null = null;
      try {
        const candidate = JSON.parse(row.desired_spec_json) as unknown;
        if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
          parsedSpec = candidate as Record<string, unknown>;
        }
      } catch {
        continue;
      }
      if (parsedSpec?.bootstrap !== true) continue;
      const bootstrapRole = parsedSpec.bootstrap_role as ControlBootstrapResourceRole;
      const specFilesCount = Array.isArray(parsedSpec.migration_files)
        ? parsedSpec.migration_files.length
        : null;
      const migrationStreamId =
        row.migration_stream_id ??
        (typeof parsedSpec.migration_stream_id === 'string'
          ? parsedSpec.migration_stream_id
          : null);
      const migrationReleaseId =
        row.migration_release_id ??
        (typeof parsedSpec.release_id === 'string' ? parsedSpec.release_id : null);
      const migrationManifestDigest =
        row.migration_manifest_digest ??
        (typeof parsedSpec.manifest_digest === 'string' ? parsedSpec.manifest_digest : null);
      const migrationState = row.migration_state ?? (row.lookup_shard_id !== null ? 'ready' : null);
      const migrationExpectedFileCount = row.migration_expected_file_count ?? specFilesCount;
      const migrationAppliedFileCount =
        row.migration_state !== null || (row.migration_applied_file_count ?? 0) > 0
          ? row.migration_applied_file_count
          : specFilesCount;
      resources.push({
        role: bootstrapRole,
        desiredResourceId: row.resource_id,
        providerDatabaseId: row.provider_resource_id ?? '',
        providerName: row.provider_name ?? '',
        ownershipFingerprint: row.ownership_fingerprint ?? '',
        bindingRef: row.binding_ref ?? '',
        manifestDigest: migrationManifestDigest ?? '',
        provisioningState: row.provisioning_state,
        observedState: row.observed_state ?? 'missing',
        observedOwnershipFingerprint: row.ownership_fingerprint,
        desiredObservedResourceId: row.observed_resource_id,
        observedResourceId: row.observed_resource_id ?? '',
        desiredSpecJson: row.desired_spec_json,
        desiredResourceScope: row.resource_scope,
        desiredTenantId: row.tenant_id,
        migrationState,
        migrationStreamId,
        migrationReleaseId,
        migrationManifestDigest,
        migrationExpectedFileCount,
        migrationAppliedFileCount,
        shardStatus: row.shard_status,
        capacityHealthStatus: row.capacity_initialized === 1 ? row.capacity_health_status : null,
        lookupStatus: row.lookup_status,
        allocationScope: mapIsolationModeToAllocationScope(row.isolation_mode),
        ownerTenantId: row.owner_tenant_id,
        assignmentCount:
          typeof row.assignment_count === 'number'
            ? row.assignment_count
            : Number.parseInt(row.assignment_count, 10),
        assignmentTenantId: row.assignment_tenant_id,
        assignmentState: row.assignment_state,
        placementIsolationPolicy: row.placement_isolation_policy,
        placementPolicyState: row.placement_policy_state,
      });
    }
    resources.sort((left, right) => String(left.role).localeCompare(String(right.role)));
    return resources;
  }

  async listWorkers(environmentId: string): Promise<BootstrapWorkerEvidence[]> {
    const [envRows, serviceRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT bootstrap_service_evidence_json
             FROM control_environments
            WHERE environment_id = ?`
        )
        .bind(environmentId)
        .all<{ bootstrap_service_evidence_json: string }>(),
      this.db
        .prepare(
          `SELECT service_name,
                  requires_tenant_core_default,
                  requires_tenant_core_users,
                  requires_tenant_pii,
                  requires_lookup
             FROM control_service_inventory
            WHERE environment_id = ? AND record_kind = 'service' AND status = 'active'
            ORDER BY service_name`
        )
        .bind(environmentId)
        .all<ServiceInventoryRow>(),
    ]);
    const evidenceMap = parseServiceEvidenceMap(
      envRows.results[0]?.bootstrap_service_evidence_json ?? '{}'
    );
    return serviceRows.results.map((row) => {
      const evidence = evidenceMap[row.service_name];
      const requiredDataRoles: ControlBootstrapResourceRole[] = [];
      if (row.requires_lookup === 1) requiredDataRoles.push('lookup');
      if (row.requires_tenant_core_default === 1) requiredDataRoles.push('tenant_core/default');
      if (row.requires_tenant_core_users === 1) requiredDataRoles.push('tenant_core/users');
      if (row.requires_tenant_pii === 1) requiredDataRoles.push('tenant_pii');
      requiredDataRoles.sort((left, right) => left.localeCompare(right));
      return {
        workerScriptName: row.service_name,
        expectedDeploymentId:
          typeof evidence?.expectedDeploymentId === 'string' ? evidence.expectedDeploymentId : null,
        expectedVersionId:
          typeof evidence?.expectedVersionId === 'string' ? evidence.expectedVersionId : null,
        expectedSettingsDigest:
          typeof evidence?.expectedSettingsDigest === 'string'
            ? evidence.expectedSettingsDigest
            : null,
        observedSettingsDigest:
          typeof evidence?.observedSettingsDigest === 'string'
            ? evidence.observedSettingsDigest
            : null,
        observedAt: typeof evidence?.observedAt === 'number' ? evidence.observedAt : null,
        verificationState: typeof evidence?.state === 'string' ? evidence.state : 'missing',
        requiredDataRoles,
      };
    });
  }

  async listPinnedReleaseStreams(
    environmentId: string,
    manifestDigest: string
  ): Promise<BootstrapReleaseStream[]> {
    const rows = await this.db
      .prepare(
        `SELECT stream_id, release_id, manifest_digest, state
           FROM control_migration_release_catalog
          WHERE environment_id = ? AND manifest_digest = ? AND state IN ('active', 'retired')
            AND stream_id IN ('core-d1', 'pii-d1', 'lookup-d1')
          ORDER BY stream_id`
      )
      .bind(environmentId, manifestDigest)
      .all<{
        stream_id: string;
        release_id: string;
        manifest_digest: string;
        state: 'active' | 'retired';
      }>();
    return rows.results.map((row) => ({
      streamId: row.stream_id,
      releaseId: row.release_id,
      manifestDigest: row.manifest_digest,
      state: row.state,
    }));
  }

  async accept(
    handoff: BootstrapHandoff,
    observations: readonly BootstrapWorkerObservation[],
    now: number
  ): Promise<void> {
    const [envRows, serviceRows, resourceRows] = await Promise.all([
      this.db
        .prepare(
          `SELECT environment_id, environment_name, lifecycle_state,
                  bootstrap_handoff_state, bootstrap_handoff_json,
                  bootstrap_service_evidence_json
             FROM control_environments
            WHERE environment_id = ?`
        )
        .bind(handoff.environmentId)
        .all<HandoffEnvironmentRow>(),
      this.db
        .prepare(
          `SELECT service_name FROM control_service_inventory
            WHERE environment_id = ? AND record_kind = 'service' AND status = 'active'`
        )
        .bind(handoff.environmentId)
        .all<{ service_name: string }>(),
      this.db
        .prepare(
          `SELECT resource_id, desired_spec_json FROM control_resources
            WHERE environment_id = ?
              AND resource_class = 'managed'
              AND resource_kind IN ('d1', 'relational_db')`
        )
        .bind(handoff.environmentId)
        .all<{ resource_id: string; desired_spec_json: string }>(),
    ]);
    const current = envRows.results[0];
    if (!current) throw new Error('control_bootstrap_accept_conflict');
    const handoffPayload = parseHandoffPayload(current.bootstrap_handoff_json);
    const evidenceMap = parseServiceEvidenceMap(current.bootstrap_service_evidence_json);
    const allEvidenceVerified = (
      candidate: Record<string, StoredBootstrapServiceEvidenceEntry>
    ): boolean => {
      const entries = Object.values(candidate);
      if (entries.length === 0) return false;
      if (entries.some((entry) => entry.state !== 'verified')) return false;
      return serviceRows.results.every(
        (service) => candidate[service.service_name]?.state === 'verified'
      );
    };

    if (current.bootstrap_handoff_state === 'accepted') {
      if (
        handoffPayload.ownershipFingerprint === handoff.ownershipFingerprint &&
        handoffPayload.releaseManifestDigest === handoff.releaseManifestDigest &&
        current.lifecycle_state === 'active' &&
        allEvidenceVerified(evidenceMap)
      ) {
        return;
      }
      throw new Error('control_bootstrap_accept_conflict');
    }

    if (
      current.bootstrap_handoff_state !== 'pending_verification' ||
      handoffPayload.ownershipFingerprint !== handoff.ownershipFingerprint ||
      handoffPayload.releaseManifestDigest !== handoff.releaseManifestDigest
    ) {
      throw new Error('control_bootstrap_accept_conflict');
    }

    const nextEvidenceMap: Record<string, StoredBootstrapServiceEvidenceEntry> = { ...evidenceMap };
    for (const observation of observations) {
      const existing = nextEvidenceMap[observation.workerScriptName];
      if (
        !existing ||
        (existing.state !== 'pending' && existing.state !== 'verified') ||
        existing.expectedSettingsDigest !== observation.settingsDigest
      ) {
        throw new Error('control_bootstrap_accept_conflict');
      }
      nextEvidenceMap[observation.workerScriptName] = {
        ...existing,
        state: 'verified',
        observedSettingsDigest: observation.settingsDigest,
        observedAt: now,
        verificationErrorCode: null,
        updatedAt: now,
      };
    }

    if (!allEvidenceVerified(nextEvidenceMap)) {
      throw new Error('control_bootstrap_accept_conflict');
    }

    const nextHandoffJson = JSON.stringify({
      ...handoffPayload,
      verificationErrorCode: null,
      verifiedAt: now,
      acceptedAt: now,
      updatedAt: now,
    });
    const nextEvidenceJson = JSON.stringify(nextEvidenceMap);
    const bootstrapLookupResourceIds = resourceRows.results
      .filter((row) => {
        try {
          const spec = JSON.parse(row.desired_spec_json) as Record<string, unknown>;
          return spec?.bootstrap === true && spec?.bootstrap_role === 'lookup';
        } catch {
          return false;
        }
      })
      .map((row) => row.resource_id);

    const lookupUpdates = bootstrapLookupResourceIds.map((resourceId) =>
      this.db
        .prepare(
          `UPDATE control_lookup_shards
              SET status = 'active', updated_at = ?
            WHERE environment_id = ? AND status = 'ready' AND desired_resource_id = ?
              AND EXISTS (
                SELECT 1 FROM control_environments
                 WHERE environment_id = ?
                   AND bootstrap_handoff_state = 'pending_verification'
                   AND bootstrap_handoff_json = ?
                   AND bootstrap_service_evidence_json = ?
              )`
        )
        .bind(
          now,
          handoff.environmentId,
          resourceId,
          handoff.environmentId,
          current.bootstrap_handoff_json,
          current.bootstrap_service_evidence_json
        )
    );

    const results = await this.db.batch([
      ...lookupUpdates,
      this.db
        .prepare(
          `UPDATE control_environments
              SET lifecycle_state = CASE
                    WHEN lifecycle_state = 'creating' THEN 'active'
                    ELSE lifecycle_state
                  END,
                  bootstrap_handoff_state = 'accepted',
                  bootstrap_handoff_json = ?,
                  bootstrap_service_evidence_json = ?,
                  updated_at = ?
            WHERE environment_id = ?
              AND bootstrap_handoff_state = 'pending_verification'
              AND bootstrap_handoff_json = ?
              AND bootstrap_service_evidence_json = ?`
        )
        .bind(
          nextHandoffJson,
          nextEvidenceJson,
          now,
          handoff.environmentId,
          current.bootstrap_handoff_json,
          current.bootstrap_service_evidence_json
        ),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, event_type, actor_type, resource_kind,
             resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, 'control.bootstrap_handoff.accepted', 'reconciler',
                    'environment', ?, 'succeeded', ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_environments
                WHERE environment_id = ? AND bootstrap_handoff_state = 'accepted'
             )
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit:${handoff.environmentId}:bootstrap-handoff:accepted`,
          handoff.environmentId,
          handoff.environmentId,
          JSON.stringify({
            ownership_fingerprint: handoff.ownershipFingerprint,
            release_manifest_digest: handoff.releaseManifestDigest,
            worker_count: observations.length,
          }),
          now,
          handoff.environmentId
        ),
    ]);

    const handoffResult = results[lookupUpdates.length];
    if ((handoffResult?.meta.changes ?? 0) !== 1) {
      const reflectedRows = await this.db
        .prepare(
          `SELECT environment_id, environment_name, lifecycle_state,
                  bootstrap_handoff_state, bootstrap_handoff_json,
                  bootstrap_service_evidence_json
             FROM control_environments
            WHERE environment_id = ?`
        )
        .bind(handoff.environmentId)
        .all<HandoffEnvironmentRow>();
      const reflected = reflectedRows.results[0];
      const reflectedHandoff = reflected
        ? parseHandoffPayload(reflected.bootstrap_handoff_json)
        : null;
      const reflectedEvidence = reflected
        ? parseServiceEvidenceMap(reflected.bootstrap_service_evidence_json)
        : null;
      if (
        reflected?.bootstrap_handoff_state === 'accepted' &&
        reflected.lifecycle_state === 'active' &&
        reflectedHandoff?.ownershipFingerprint === handoff.ownershipFingerprint &&
        reflectedHandoff?.releaseManifestDigest === handoff.releaseManifestDigest &&
        reflectedEvidence !== null &&
        allEvidenceVerified(reflectedEvidence)
      ) {
        return;
      }
      throw new Error('control_bootstrap_accept_conflict');
    }
  }

  async recordWorkerObservations(
    handoff: BootstrapHandoff,
    observations: readonly BootstrapWorkerObservation[],
    now: number
  ): Promise<void> {
    if (observations.length === 0) throw new Error(TRANSIENT_NOT_READY_ERROR);
    const envRows = await this.db
      .prepare(
        `SELECT bootstrap_handoff_state, bootstrap_handoff_json, bootstrap_service_evidence_json
           FROM control_environments
          WHERE environment_id = ?`
      )
      .bind(handoff.environmentId)
      .all<{
        bootstrap_handoff_state: string;
        bootstrap_handoff_json: string;
        bootstrap_service_evidence_json: string;
      }>();
    const current = envRows.results[0];
    if (!current || current.bootstrap_handoff_state !== 'pending_verification') {
      throw new Error(TRANSIENT_NOT_READY_ERROR);
    }
    const handoffPayload = parseHandoffPayload(current.bootstrap_handoff_json);
    if (
      handoffPayload.ownershipFingerprint !== handoff.ownershipFingerprint ||
      handoffPayload.releaseManifestDigest !== handoff.releaseManifestDigest
    ) {
      throw new Error(TRANSIENT_NOT_READY_ERROR);
    }
    const nextEvidenceMap = parseServiceEvidenceMap(current.bootstrap_service_evidence_json);
    for (const observation of observations) {
      const existing = nextEvidenceMap[observation.workerScriptName];
      if (
        !existing ||
        (existing.state !== 'pending' && existing.state !== 'verified') ||
        existing.expectedSettingsDigest !== observation.settingsDigest
      ) {
        throw new Error(TRANSIENT_NOT_READY_ERROR);
      }
      nextEvidenceMap[observation.workerScriptName] = {
        ...existing,
        state: 'verified',
        observedSettingsDigest: observation.settingsDigest,
        observedAt: now,
        verificationErrorCode: null,
        updatedAt: now,
      };
    }
    const [result] = await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_environments
              SET bootstrap_service_evidence_json = ?, updated_at = ?
            WHERE environment_id = ?
              AND bootstrap_handoff_state = 'pending_verification'
              AND bootstrap_handoff_json = ?
              AND bootstrap_service_evidence_json = ?`
        )
        .bind(
          JSON.stringify(nextEvidenceMap),
          now,
          handoff.environmentId,
          current.bootstrap_handoff_json,
          current.bootstrap_service_evidence_json
        ),
    ]);
    if ((result?.meta.changes ?? 0) !== 1) {
      throw new Error(TRANSIENT_NOT_READY_ERROR);
    }
  }

  async block(handoff: BootstrapHandoff, errorCode: string, now: number): Promise<void> {
    if (!SAFE_ERROR.test(errorCode)) throw new Error('control_bootstrap_error_code_invalid');
    const envRows = await this.db
      .prepare(
        `SELECT bootstrap_handoff_state, bootstrap_handoff_json
           FROM control_environments
          WHERE environment_id = ?`
      )
      .bind(handoff.environmentId)
      .all<{ bootstrap_handoff_state: string; bootstrap_handoff_json: string }>();
    const current = envRows.results[0];
    if (!current || current.bootstrap_handoff_state !== 'pending_verification') {
      return;
    }
    const handoffPayload = parseHandoffPayload(current.bootstrap_handoff_json);
    const nextHandoffJson = JSON.stringify({
      ...handoffPayload,
      verificationErrorCode: errorCode,
      verifiedAt: now,
      updatedAt: now,
    });
    await this.db.batch([
      this.db
        .prepare(
          `UPDATE control_environments
              SET bootstrap_handoff_state = 'blocked',
                  bootstrap_handoff_json = ?,
                  updated_at = ?
            WHERE environment_id = ?
              AND bootstrap_handoff_state = 'pending_verification'
              AND bootstrap_handoff_json = ?`
        )
        .bind(nextHandoffJson, now, handoff.environmentId, current.bootstrap_handoff_json),
      this.db
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, event_type, actor_type, resource_kind,
             resource_id, outcome, redacted_payload_json, created_at
           ) SELECT ?, ?, 'control.bootstrap_handoff.blocked', 'reconciler',
                    'environment', ?, 'blocked', ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_environments
                WHERE environment_id = ? AND bootstrap_handoff_state = 'blocked'
             )
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit:${handoff.environmentId}:bootstrap-handoff:blocked:${errorCode}`,
          handoff.environmentId,
          handoff.environmentId,
          JSON.stringify({ error_code: errorCode }),
          now,
          handoff.environmentId
        ),
    ]);
  }
}
