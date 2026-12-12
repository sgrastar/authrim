import { managedPluginResourceName } from '@authrim/ar-lib-core/control-plane';
import type { D1Database, D1PreparedStatement } from '@cloudflare/workers-types';
import type {
  ControlD1ApiClient,
  ControlKvApiClient,
  ControlR2ApiClient,
} from './control-api-clients';

const SHA256 = /^[a-f0-9]{64}$/u;
const LEASE_SECONDS = 60;

interface ResourceRow {
  plugin_resource_id: string;
  environment_id: string;
  operation_id: string;
  plugin_installation_id: string;
  tenant_id: string;
  resource_kind: 'd1' | 'kv_namespace' | 'r2_bucket';
  logical_resource_id: string;
  lifecycle_mode: 'managed' | 'existing';
  provider_resource_id: string | null;
  provider_name: string | null;
  provider_create_state: 'not_started' | 'issued' | 'identified' | 'legacy_unverified';
  provider_creation_date: string | null;
  provider_ownership_marker_key: string | null;
  provider_ownership_id: string | null;
  provider_identity_checkpointed_at: number | null;
  desired_spec_json: string;
  status: 'pending' | 'provisioning';
  operation_status: 'queued' | 'running' | 'waiting_retry';
  next_attempt_at: number | null;
}

interface ClaimedOperation {
  fencing_token: number;
  attempt_count: number;
}

interface DesiredSpec {
  ownershipFingerprint: string;
  ownership: 'authrim_managed' | 'external_reference';
  deleteProviderResource: boolean;
}

interface ProviderIdentity {
  id: string;
  name: string;
}

export interface PluginResourceReconcilerClients {
  d1: ControlD1ApiClient;
  kv: ControlKvApiClient;
  r2: ControlR2ApiClient;
}

function parseDesiredSpec(row: ResourceRow): DesiredSpec {
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.desired_spec_json);
  } catch {
    throw new Error('plugin_resource_desired_spec_invalid');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('plugin_resource_desired_spec_invalid');
  }
  const value = parsed as Record<string, unknown>;
  if (
    typeof value.ownershipFingerprint !== 'string' ||
    !SHA256.test(value.ownershipFingerprint) ||
    !['authrim_managed', 'external_reference'].includes(String(value.ownership)) ||
    typeof value.deleteProviderResource !== 'boolean' ||
    (row.lifecycle_mode === 'managed') !== (value.ownership === 'authrim_managed') ||
    (row.lifecycle_mode === 'managed') !== value.deleteProviderResource
  ) {
    throw new Error('plugin_resource_desired_spec_invalid');
  }
  return value as unknown as DesiredSpec;
}

export { managedPluginResourceName } from '@authrim/ar-lib-core/control-plane';

function errorStatus(error: unknown): number | null {
  if (!error || typeof error !== 'object' || Array.isArray(error)) return null;
  const status = (error as { status?: unknown }).status;
  return Number.isSafeInteger(status) ? (status as number) : null;
}

function failure(error: unknown): { code: string; permanent: boolean } {
  const message = error instanceof Error ? error.message : '';
  const status = errorStatus(error);
  if (
    message === 'operator_action_required' ||
    status === 401 ||
    status === 403 ||
    (message.startsWith('cloudflare_') && message.includes('_token_required_for:'))
  ) {
    return { code: 'operator_action_required', permanent: true };
  }
  if (
    message.startsWith('plugin_resource_') ||
    (status !== null && status >= 400 && status < 500 && status !== 408 && status !== 429)
  ) {
    return {
      code: message.startsWith('plugin_resource_')
        ? message
        : 'plugin_resource_provider_request_rejected',
      permanent: true,
    };
  }
  return { code: 'plugin_resource_provider_request_failed', permanent: false };
}

function retryDelay(attemptCount: number): number {
  return Math.min(900, 30 * 2 ** Math.min(Math.max(attemptCount - 1, 0), 5));
}

export class PluginResourceReconciler {
  constructor(
    private readonly database: D1Database,
    private readonly clients: PluginResourceReconcilerClients,
    private readonly now: () => number = () => Math.floor(Date.now() / 1_000)
  ) {}

  async reconcile(limit = 10): Promise<number> {
    const boundedLimit = Math.max(1, Math.min(25, Math.floor(limit)));
    const now = this.now();
    const candidates = await this.database
      .prepare(
        `SELECT resource.resource_id AS plugin_resource_id,
                resource.environment_id,
                resource.origin_operation_id AS operation_id,
                resource.plugin_installation_id,
                resource.tenant_id,
                resource.resource_kind,
                resource.logical_id AS logical_resource_id,
                resource.lifecycle_mode,
                resource.provider_resource_id,
                resource.provider_name,
                resource.provider_create_state,
                resource.provider_creation_date,
                resource.provider_ownership_marker_key,
                resource.provider_ownership_id,
                resource.provider_identity_checkpointed_at,
                resource.desired_spec_json,
                resource.provisioning_state AS status,
                operation.status AS operation_status,
                operation.next_attempt_at
           FROM control_resources AS resource
           JOIN control_operations AS operation
             ON operation.operation_id = resource.origin_operation_id
            AND operation.environment_id = resource.environment_id
          WHERE resource.resource_class = 'plugin'
            AND resource.provisioning_state IN ('pending', 'provisioning')
            AND operation.status IN ('queued', 'running', 'waiting_retry')
            AND (operation.next_attempt_at IS NULL OR operation.next_attempt_at <= ?)
          ORDER BY operation.created_at, resource.resource_id
          LIMIT ?`
      )
      .bind(now, boundedLimit)
      .all<ResourceRow>();
    let processed = 0;
    for (const row of candidates.results) {
      if (!(await this.reconcileOne(row))) continue;
      processed += 1;
    }
    return processed;
  }

  private async reconcileOne(row: ResourceRow): Promise<boolean> {
    const now = this.now();
    const claimed = await this.database
      .prepare(
        `UPDATE control_operations
            SET status = 'running', lock_owner = 'plugin-resource-reconciler',
                lock_expires_at = ?, fencing_token = fencing_token + 1,
                attempt_count = attempt_count + 1, next_attempt_at = NULL,
                started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ? AND environment_id = ?
            AND status IN ('queued', 'running', 'waiting_retry')
            AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
            AND (lock_owner IS NULL OR lock_expires_at IS NULL OR lock_expires_at <= ?)
          RETURNING fencing_token, attempt_count`
      )
      .bind(now + LEASE_SECONDS, now, now, row.operation_id, row.environment_id, now, now)
      .first<ClaimedOperation>();
    if (!claimed) return false;

    const current = await this.database
      .prepare(
        `SELECT provisioning_state AS status
           FROM control_resources
          WHERE resource_id = ?
            AND environment_id = ?
            AND resource_class = 'plugin'
            AND origin_operation_id = ?`
      )
      .bind(row.plugin_resource_id, row.environment_id, row.operation_id)
      .first<{ status: string }>();
    if (!current || (current.status !== 'pending' && current.status !== 'provisioning')) {
      await this.database
        .prepare(
          `UPDATE control_operations
              SET lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND lock_owner = 'plugin-resource-reconciler' AND fencing_token = ?`
        )
        .bind(now, row.operation_id, row.environment_id, claimed.fencing_token)
        .run();
      return false;
    }

    let desired: DesiredSpec;
    try {
      desired = parseDesiredSpec(row);
    } catch (error) {
      await this.recordFailure(row, claimed, error);
      return true;
    }
    const stepKey = `plugin_resource_${desired.ownershipFingerprint.slice(0, 20)}_provider`;
    await this.database
      .prepare(
        `UPDATE control_operation_targets
            SET status = 'running', attempt_count = attempt_count + 1,
                started_at = COALESCE(started_at, ?), updated_at = ?
          WHERE operation_id = ?
            AND target_kind = 'step'
            AND target_key = ?
            AND status IN ('queued', 'waiting_retry')`
      )
      .bind(now, now, row.operation_id, stepKey)
      .run();

    try {
      const identity = await this.ensureProviderResource(row, desired, claimed);
      await this.assertUnclaimed(row, identity);
      await this.recordSuccess(row, claimed, stepKey, identity);
    } catch (error) {
      await this.recordFailure(row, claimed, error, stepKey);
    }
    return true;
  }

  private async ensureProviderResource(
    row: ResourceRow,
    desired: DesiredSpec,
    claim: ClaimedOperation
  ): Promise<ProviderIdentity> {
    if (row.lifecycle_mode === 'existing') return this.verifyExisting(row);
    const name = managedPluginResourceName(
      row.environment_id,
      desired.ownershipFingerprint,
      row.resource_kind
    );
    if (row.resource_kind === 'r2_bucket') {
      // Runtime Control has only the account bearer API and cannot establish the object-level
      // ownership marker required for a safe R2 identity. Setup owns this provider mutation.
      throw new Error('operator_action_required');
    }
    return row.resource_kind === 'd1'
      ? this.ensureManagedD1(row, claim, name)
      : this.ensureManagedKv(row, claim, name);
  }

  private isDefiniteCreateRejection(error: unknown): boolean {
    const status = errorStatus(error);
    return (
      status === 401 ||
      status === 403 ||
      status === 429 ||
      (status !== null && status >= 400 && status < 500 && status !== 408)
    );
  }

  private async ensureManagedD1(
    row: ResourceRow,
    claim: ClaimedOperation,
    expectedName: string
  ): Promise<ProviderIdentity> {
    if (row.provider_create_state === 'legacy_unverified') {
      throw new Error('plugin_resource_provider_checkpoint_invalid');
    }
    let database;
    if (row.provider_create_state === 'identified') {
      if (
        !row.provider_resource_id ||
        row.provider_name !== expectedName ||
        row.provider_identity_checkpointed_at === null
      ) {
        throw new Error('plugin_resource_provider_checkpoint_invalid');
      }
      database = await this.clients.d1.getD1Database(row.provider_resource_id);
    } else if (row.provider_create_state === 'issued') {
      throw new Error('plugin_resource_create_outcome_ambiguous');
    } else if (row.provider_resource_id && row.provider_name) {
      // The old coordinator can write an exact UUID between expand migration and coordinator
      // cutover. Verify that UUID, then upgrade the row without using its mutable name as evidence.
      database = await this.clients.d1.getD1Database(row.provider_resource_id);
      if (database.uuid !== row.provider_resource_id || database.name !== row.provider_name) {
        throw new Error('plugin_resource_provider_reflection_mismatch');
      }
      await this.checkpointProviderIdentity(row, claim, {
        id: database.uuid,
        name: database.name,
      });
    } else {
      if (
        (await this.clients.d1.listD1Databases()).some(
          (candidate) => candidate.name === expectedName
        )
      ) {
        throw new Error('plugin_resource_provider_name_conflict');
      }
      await this.markCreateIssued(row, claim);
      try {
        database = await this.clients.d1.createD1Database({ name: expectedName });
      } catch (error) {
        if (this.isDefiniteCreateRejection(error)) {
          await this.markCreateDefinitelyRejected(row, claim);
          throw error;
        }
        throw new Error('plugin_resource_create_outcome_ambiguous');
      }
      if (!database.uuid) throw new Error('plugin_resource_create_outcome_ambiguous');
      await this.checkpointProviderIdentity(row, claim, {
        id: database.uuid,
        name: database.name,
      });
    }
    if (
      !database.uuid ||
      (row.provider_resource_id !== null && database.uuid !== row.provider_resource_id) ||
      database.name !== expectedName
    ) {
      throw new Error('plugin_resource_provider_reflection_mismatch');
    }
    if (database.read_replication?.mode !== 'disabled') {
      await this.clients.d1.updateD1Database(database.uuid, {
        read_replication: { mode: 'disabled' },
      });
    }
    const reflected = await this.clients.d1.getD1Database(database.uuid);
    if (reflected.uuid !== database.uuid || reflected.name !== expectedName) {
      throw new Error('plugin_resource_provider_reflection_mismatch');
    }
    return { id: reflected.uuid, name: reflected.name };
  }

  private async ensureManagedKv(
    row: ResourceRow,
    claim: ClaimedOperation,
    expectedName: string
  ): Promise<ProviderIdentity> {
    if (row.provider_create_state === 'legacy_unverified') {
      throw new Error('plugin_resource_provider_checkpoint_invalid');
    }
    let namespace;
    if (row.provider_create_state === 'identified') {
      if (
        !row.provider_resource_id ||
        row.provider_name !== expectedName ||
        row.provider_identity_checkpointed_at === null
      ) {
        throw new Error('plugin_resource_provider_checkpoint_invalid');
      }
      namespace = (await this.clients.kv.listKvNamespaces()).find(
        (candidate) => candidate.id === row.provider_resource_id
      );
      if (!namespace) throw new Error('plugin_resource_provider_reflection_mismatch');
    } else if (row.provider_create_state === 'issued') {
      throw new Error('plugin_resource_create_outcome_ambiguous');
    } else if (row.provider_resource_id && row.provider_name) {
      namespace = (await this.clients.kv.listKvNamespaces()).find(
        (candidate) => candidate.id === row.provider_resource_id
      );
      if (!namespace || namespace.title !== row.provider_name) {
        throw new Error('plugin_resource_provider_reflection_mismatch');
      }
      await this.checkpointProviderIdentity(row, claim, {
        id: namespace.id,
        name: namespace.title,
      });
    } else {
      if (
        (await this.clients.kv.listKvNamespaces()).some(
          (candidate) => candidate.title === expectedName
        )
      ) {
        throw new Error('plugin_resource_provider_name_conflict');
      }
      await this.markCreateIssued(row, claim);
      try {
        namespace = await this.clients.kv.createKvNamespace(expectedName);
      } catch (error) {
        if (this.isDefiniteCreateRejection(error)) {
          await this.markCreateDefinitelyRejected(row, claim);
          throw error;
        }
        throw new Error('plugin_resource_create_outcome_ambiguous');
      }
      if (!namespace.id) throw new Error('plugin_resource_create_outcome_ambiguous');
      await this.checkpointProviderIdentity(row, claim, {
        id: namespace.id,
        name: namespace.title,
      });
    }
    if (
      !namespace ||
      (row.provider_resource_id !== null && namespace.id !== row.provider_resource_id) ||
      namespace.title !== expectedName
    ) {
      throw new Error('plugin_resource_provider_reflection_mismatch');
    }
    const reflected = (await this.clients.kv.listKvNamespaces()).find(
      (candidate) => candidate.id === namespace.id
    );
    if (!reflected || reflected.title !== expectedName) {
      throw new Error('plugin_resource_provider_reflection_mismatch');
    }
    return { id: reflected.id, name: reflected.title };
  }

  private async markCreateIssued(row: ResourceRow, claim: ClaimedOperation): Promise<void> {
    const result = await this.database
      .prepare(
        `UPDATE control_resources
            SET provider_create_state = 'issued',
                provisioning_state = 'provisioning',
                create_started_at = COALESCE(create_started_at, ?),
                updated_at = ?
          WHERE resource_id = ?
            AND environment_id = ?
            AND resource_class = 'plugin'
            AND origin_operation_id = ?
            AND lifecycle_mode = 'managed'
            AND provider_create_state = 'not_started'
            AND provider_resource_id IS NULL
            AND provider_name IS NULL
            AND EXISTS (
              SELECT 1 FROM control_operations operation
               WHERE operation.operation_id = ? AND operation.environment_id = ?
                 AND operation.lock_owner = 'plugin-resource-reconciler'
                 AND operation.fencing_token = ? AND operation.status = 'running'
            )`
      )
      .bind(
        this.now(),
        this.now(),
        row.plugin_resource_id,
        row.environment_id,
        row.operation_id,
        row.operation_id,
        row.environment_id,
        claim.fencing_token
      )
      .run();
    if (Number(result.meta.changes ?? 0) !== 1) {
      throw new Error('plugin_resource_create_issue_checkpoint_failed');
    }
  }

  private async markCreateDefinitelyRejected(
    row: ResourceRow,
    claim: ClaimedOperation
  ): Promise<void> {
    const result = await this.database
      .prepare(
        `UPDATE control_resources
            SET provider_create_state = 'not_started',
                provisioning_state = 'pending',
                updated_at = ?
          WHERE resource_id = ?
            AND environment_id = ?
            AND resource_class = 'plugin'
            AND origin_operation_id = ?
            AND lifecycle_mode = 'managed'
            AND provider_create_state = 'issued'
            AND provider_resource_id IS NULL
            AND provider_name IS NULL
            AND EXISTS (
              SELECT 1 FROM control_operations operation
               WHERE operation.operation_id = ? AND operation.environment_id = ?
                 AND operation.lock_owner = 'plugin-resource-reconciler'
                 AND operation.fencing_token = ? AND operation.status = 'running'
            )`
      )
      .bind(
        this.now(),
        row.plugin_resource_id,
        row.environment_id,
        row.operation_id,
        row.operation_id,
        row.environment_id,
        claim.fencing_token
      )
      .run();
    if (Number(result.meta.changes ?? 0) !== 1) {
      throw new Error('plugin_resource_create_rejection_checkpoint_failed');
    }
  }

  private async checkpointProviderIdentity(
    row: ResourceRow,
    claim: ClaimedOperation,
    identity: ProviderIdentity
  ): Promise<void> {
    if (!identity.id || !identity.name) {
      throw new Error('plugin_resource_create_outcome_ambiguous');
    }
    const now = this.now();
    const result = await this.database
      .prepare(
        `UPDATE control_resources
            SET provider_create_state = 'identified',
                provider_resource_id = ?,
                provider_name = ?,
                provider_identity_checkpointed_at = COALESCE(provider_identity_checkpointed_at, ?),
                updated_at = ?
          WHERE resource_id = ?
            AND environment_id = ?
            AND resource_class = 'plugin'
            AND origin_operation_id = ?
            AND lifecycle_mode = 'managed'
            AND (
              (provider_create_state = 'issued' AND provider_resource_id IS NULL AND provider_name IS NULL) OR
              (provider_create_state = 'not_started' AND provider_resource_id = ? AND provider_name = ?) OR
              (provider_create_state = 'identified' AND provider_resource_id = ? AND provider_name = ?)
            )
            AND EXISTS (
              SELECT 1 FROM control_operations operation
               WHERE operation.operation_id = ? AND operation.environment_id = ?
                 AND operation.lock_owner = 'plugin-resource-reconciler'
                 AND operation.fencing_token = ? AND operation.status = 'running'
            )`
      )
      .bind(
        identity.id,
        identity.name,
        now,
        now,
        row.plugin_resource_id,
        row.environment_id,
        row.operation_id,
        identity.id,
        identity.name,
        identity.id,
        identity.name,
        row.operation_id,
        row.environment_id,
        claim.fencing_token
      )
      .run();
    if (Number(result.meta.changes ?? 0) !== 1) {
      throw new Error('plugin_resource_provider_identity_checkpoint_failed');
    }
    const reflected = await this.database
      .prepare(
        `SELECT provider_create_state, provider_resource_id, provider_name,
                provider_identity_checkpointed_at
           FROM control_resources
          WHERE resource_id = ?
            AND environment_id = ?
            AND resource_class = 'plugin'
            AND origin_operation_id = ?`
      )
      .bind(row.plugin_resource_id, row.environment_id, row.operation_id)
      .first<{
        provider_create_state: string;
        provider_resource_id: string | null;
        provider_name: string | null;
        provider_identity_checkpointed_at: number | null;
      }>();
    if (
      !reflected ||
      reflected.provider_create_state !== 'identified' ||
      reflected.provider_resource_id !== identity.id ||
      reflected.provider_name !== identity.name ||
      reflected.provider_identity_checkpointed_at === null
    ) {
      throw new Error('plugin_resource_provider_identity_checkpoint_failed');
    }
  }

  private async verifyExisting(row: ResourceRow): Promise<ProviderIdentity> {
    if (!row.provider_resource_id || !row.provider_name) {
      throw new Error('plugin_resource_existing_identity_missing');
    }
    if (row.resource_kind === 'd1') {
      const database = await this.clients.d1.getD1Database(row.provider_resource_id);
      if (database.uuid !== row.provider_resource_id || database.name !== row.provider_name) {
        throw new Error('plugin_resource_existing_identity_mismatch');
      }
      return { id: database.uuid, name: database.name };
    }
    if (row.resource_kind === 'kv_namespace') {
      const namespace = (await this.clients.kv.listKvNamespaces()).find(
        (candidate) => candidate.id === row.provider_resource_id
      );
      if (!namespace || namespace.title !== row.provider_name) {
        throw new Error('plugin_resource_existing_identity_mismatch');
      }
      return { id: namespace.id, name: namespace.title };
    }
    if (row.provider_resource_id !== row.provider_name) {
      throw new Error('plugin_resource_existing_identity_mismatch');
    }
    const bucket = (await this.clients.r2.listR2Buckets()).find(
      (candidate) => candidate.name === row.provider_name
    );
    if (!bucket) throw new Error('plugin_resource_existing_identity_mismatch');
    return { id: bucket.name, name: bucket.name };
  }

  private async assertUnclaimed(row: ResourceRow, identity: ProviderIdentity): Promise<void> {
    const collision = await this.database
      .prepare(
        `SELECT resource_id
           FROM control_resources
          WHERE environment_id = ?
            AND resource_class = 'plugin'
            AND resource_kind = ?
            AND provisioning_state <> 'deleted'
            AND resource_id <> ?
            AND (provider_resource_id = ? OR provider_name = ?)
          LIMIT 1`
      )
      .bind(
        row.environment_id,
        row.resource_kind,
        row.plugin_resource_id,
        identity.id,
        identity.name
      )
      .first<{ resource_id: string }>();
    if (collision) throw new Error('plugin_resource_provider_already_claimed');
  }

  private async recordSuccess(
    row: ResourceRow,
    claim: ClaimedOperation,
    stepKey: string,
    identity: ProviderIdentity
  ): Promise<void> {
    const now = this.now();
    const nextStatus = 'ready';
    const results = await this.database.batch([
      this.database
        .prepare(
          `UPDATE control_operation_targets
              SET status = 'succeeded', observed_resource_id = ?, completed_at = ?, updated_at = ?
            WHERE operation_id = ?
              AND target_kind = 'step'
              AND target_key = ?
              AND status = 'running'
              AND EXISTS (
                SELECT 1 FROM control_resources resource
                 WHERE resource.resource_id = ?
                   AND resource.environment_id = ?
                   AND resource.resource_class = 'plugin'
                   AND resource.origin_operation_id = ?
                   AND (
                     (resource.lifecycle_mode = 'existing'
                       AND resource.provider_resource_id = ?
                       AND resource.provider_name = ?) OR
                     (resource.lifecycle_mode = 'managed'
                       AND resource.provider_create_state = 'identified'
                       AND resource.provider_resource_id = ?
                       AND resource.provider_name = ?
                       AND resource.provider_identity_checkpointed_at IS NOT NULL)
                   )
              )
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND environment_id = ?
                   AND status = 'running'
                   AND lock_owner = 'plugin-resource-reconciler' AND fencing_token = ?
              )`
        )
        .bind(
          identity.id,
          now,
          now,
          row.operation_id,
          stepKey,
          row.plugin_resource_id,
          row.environment_id,
          row.operation_id,
          identity.id,
          identity.name,
          identity.id,
          identity.name,
          row.operation_id,
          row.environment_id,
          claim.fencing_token
        ),
      this.database
        .prepare(
          `UPDATE control_resources
              SET provider_resource_id = ?, provider_name = ?, provisioning_state = ?, updated_at = ?
            WHERE resource_id = ?
              AND environment_id = ?
              AND resource_class = 'plugin'
              AND origin_operation_id = ?
              AND (
                (lifecycle_mode = 'existing'
                  AND provider_resource_id = ?
                  AND provider_name = ?) OR
                (lifecycle_mode = 'managed'
                  AND provider_create_state = 'identified'
                  AND provider_resource_id = ?
                  AND provider_name = ?
                  AND provider_identity_checkpointed_at IS NOT NULL)
              )
              AND EXISTS (
                SELECT 1 FROM control_operation_targets step
                 WHERE step.operation_id = ?
                   AND step.target_kind = 'step'
                   AND step.target_key = ?
                   AND step.status = 'succeeded'
                   AND step.observed_resource_id = ?
                   AND step.completed_at = ?
              )
              AND EXISTS (
                SELECT 1 FROM control_operations
                 WHERE operation_id = ? AND environment_id = ?
                   AND status = 'running'
                   AND lock_owner = 'plugin-resource-reconciler' AND fencing_token = ?
              )`
        )
        .bind(
          identity.id,
          identity.name,
          nextStatus,
          now,
          row.plugin_resource_id,
          row.environment_id,
          row.operation_id,
          identity.id,
          identity.name,
          identity.id,
          identity.name,
          row.operation_id,
          stepKey,
          identity.id,
          now,
          row.operation_id,
          row.environment_id,
          claim.fencing_token
        ),
      this.database
        .prepare(
          `UPDATE control_operations
              SET lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ?
              AND status = 'running'
              AND lock_owner = 'plugin-resource-reconciler' AND fencing_token = ?
              AND EXISTS (
                SELECT 1 FROM control_resources resource
                 WHERE resource.resource_id = ?
                   AND resource.environment_id = ?
                   AND resource.resource_class = 'plugin'
                   AND resource.origin_operation_id = ?
                   AND resource.provisioning_state = 'ready'
                   AND resource.provider_resource_id = ?
                   AND resource.provider_name = ?
              )
              AND EXISTS (
                SELECT 1 FROM control_operation_targets step
                 WHERE step.operation_id = ?
                   AND step.target_kind = 'step'
                   AND step.target_key = ?
                   AND step.status = 'succeeded'
                   AND step.observed_resource_id = ?
                   AND step.completed_at = ?
              )`
        )
        .bind(
          now,
          row.operation_id,
          row.environment_id,
          claim.fencing_token,
          row.plugin_resource_id,
          row.environment_id,
          row.operation_id,
          identity.id,
          identity.name,
          row.operation_id,
          stepKey,
          identity.id,
          now
        ),
      this.database
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, ?, ?, 'plugin.resource.provider.ready', 'worker',
                  'ar-control', 'plugin_resource', ?, 'succeeded', ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_operations operation
                WHERE operation.operation_id = ? AND operation.environment_id = ?
                  AND operation.status = 'running'
                  AND operation.lock_owner IS NULL
                  AND operation.lock_expires_at IS NULL
                  AND operation.fencing_token = ?
             )
             AND EXISTS (
               SELECT 1 FROM control_operation_targets step
                WHERE step.operation_id = ?
                  AND step.target_kind = 'step'
                  AND step.target_key = ?
                  AND step.status = 'succeeded'
                  AND step.observed_resource_id = ?
                  AND step.completed_at = ?
             )
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit_plugin_provider_${row.plugin_resource_id.slice(-32)}_${claim.fencing_token}`,
          row.environment_id,
          row.operation_id,
          row.plugin_resource_id,
          JSON.stringify({
            kind: row.resource_kind,
            lifecycleMode: row.lifecycle_mode,
          }),
          now,
          row.operation_id,
          row.environment_id,
          claim.fencing_token,
          row.operation_id,
          stepKey,
          identity.id,
          now
        ),
    ]);
    if (results.slice(0, 3).some((item) => Number(item.meta?.changes ?? 0) !== 1)) {
      throw new Error('plugin_resource_provider_projection_mismatch');
    }
    const reflected = await this.database
      .prepare(
        `SELECT resource.provisioning_state,
                resource.provider_resource_id,
                resource.provider_name,
                step.status AS step_status,
                step.observed_resource_id,
                operation.status AS operation_status,
                operation.lock_owner,
                operation.fencing_token
           FROM control_resources resource
           JOIN control_operation_targets step
             ON step.operation_id = resource.origin_operation_id
            AND step.target_kind = 'step'
            AND step.target_key = ?
           JOIN control_operations operation
             ON operation.operation_id = resource.origin_operation_id
            AND operation.environment_id = resource.environment_id
          WHERE resource.resource_id = ?
            AND resource.environment_id = ?
            AND resource.resource_class = 'plugin'
            AND resource.origin_operation_id = ?`
      )
      .bind(stepKey, row.plugin_resource_id, row.environment_id, row.operation_id)
      .first<{
        provisioning_state: string;
        provider_resource_id: string | null;
        provider_name: string | null;
        step_status: string;
        observed_resource_id: string | null;
        operation_status: string;
        lock_owner: string | null;
        fencing_token: number;
      }>();
    if (
      !reflected ||
      reflected.provisioning_state !== 'ready' ||
      reflected.provider_resource_id !== identity.id ||
      reflected.provider_name !== identity.name ||
      reflected.step_status !== 'succeeded' ||
      reflected.observed_resource_id !== identity.id ||
      reflected.operation_status !== 'running' ||
      reflected.lock_owner !== null ||
      Number(reflected.fencing_token) !== claim.fencing_token
    ) {
      throw new Error('plugin_resource_provider_projection_mismatch');
    }
  }

  private async recordFailure(
    row: ResourceRow,
    claim: ClaimedOperation,
    error: unknown,
    stepKey?: string
  ): Promise<void> {
    const now = this.now();
    const result = failure(error);
    const operationStatus = result.permanent ? 'blocked' : 'waiting_retry';
    const resourceStatus = result.permanent ? 'failed' : 'pending';
    const stepStatus = result.permanent ? 'blocked' : 'waiting_retry';
    const nextAttemptAt = result.permanent ? null : now + retryDelay(claim.attempt_count);
    const desired = (() => {
      try {
        return parseDesiredSpec(row);
      } catch {
        return null;
      }
    })();
    const resolvedStepKey =
      stepKey ??
      (desired ? `plugin_resource_${desired.ownershipFingerprint.slice(0, 20)}_provider` : null);
    const statements: D1PreparedStatement[] = [];
    if (resolvedStepKey) {
      statements.push(
        this.database
          .prepare(
            `UPDATE control_operation_targets
                SET status = ?, next_attempt_at = ?, last_error_code = ?,
                    last_error_redacted = ?, updated_at = ?
              WHERE operation_id = ?
                AND target_kind = 'step'
                AND target_key = ?
                AND status = 'running'
                AND EXISTS (
                  SELECT 1 FROM control_operations operation
                   WHERE operation.operation_id = ? AND operation.environment_id = ?
                     AND operation.status = 'running'
                     AND operation.lock_owner = 'plugin-resource-reconciler'
                     AND operation.fencing_token = ?
                )`
          )
          .bind(
            stepStatus,
            nextAttemptAt,
            result.code,
            result.code,
            now,
            row.operation_id,
            resolvedStepKey,
            row.operation_id,
            row.environment_id,
            claim.fencing_token
          )
      );
    }
    const stepExistsGuard = resolvedStepKey
      ? `AND EXISTS (
           SELECT 1 FROM control_operation_targets step
            WHERE step.operation_id = ?
              AND step.target_kind = 'step'
              AND step.target_key = ?
              AND step.status = ?
              AND COALESCE(step.next_attempt_at, -1) = COALESCE(?, -1)
              AND step.last_error_code = ?
         )`
      : '';
    const stepExistsParams = resolvedStepKey
      ? [row.operation_id, resolvedStepKey, stepStatus, nextAttemptAt, result.code]
      : [];
    statements.push(
      this.database
        .prepare(
          `UPDATE control_resources
              SET provisioning_state = ?, updated_at = ?
            WHERE resource_id = ?
              AND environment_id = ?
              AND resource_class = 'plugin'
              AND origin_operation_id = ?
              AND EXISTS (
                SELECT 1 FROM control_operations operation
                 WHERE operation.operation_id = ? AND operation.environment_id = ?
                   AND operation.status = 'running'
                   AND operation.lock_owner = 'plugin-resource-reconciler'
                   AND operation.fencing_token = ?
              )
              ${stepExistsGuard}`
        )
        .bind(
          resourceStatus,
          now,
          row.plugin_resource_id,
          row.environment_id,
          row.operation_id,
          row.operation_id,
          row.environment_id,
          claim.fencing_token,
          ...stepExistsParams
        ),
      this.database
        .prepare(
          `UPDATE control_operations
              SET status = ?, next_attempt_at = ?, last_error_code = ?,
                  last_error_redacted = ?, lock_owner = NULL, lock_expires_at = NULL, updated_at = ?
            WHERE operation_id = ? AND environment_id = ? AND status = 'running'
              AND lock_owner = 'plugin-resource-reconciler' AND fencing_token = ?
              AND EXISTS (
                SELECT 1 FROM control_resources resource
                 WHERE resource.resource_id = ?
                   AND resource.environment_id = ?
                   AND resource.resource_class = 'plugin'
                   AND resource.origin_operation_id = ?
                   AND resource.provisioning_state = ?
              )
              ${stepExistsGuard}`
        )
        .bind(
          operationStatus,
          nextAttemptAt,
          result.code,
          result.code,
          now,
          row.operation_id,
          row.environment_id,
          claim.fencing_token,
          row.plugin_resource_id,
          row.environment_id,
          row.operation_id,
          resourceStatus,
          ...stepExistsParams
        ),
      this.database
        .prepare(
          `INSERT INTO control_audit_events (
             event_id, environment_id, operation_id, event_type, actor_type, actor_id,
             resource_kind, resource_id, outcome, redacted_payload_json, created_at
           )
           SELECT ?, ?, ?, 'plugin.resource.provider.failed', 'worker',
                  'ar-control', 'plugin_resource', ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM control_operations operation
                WHERE operation.operation_id = ? AND operation.environment_id = ?
                  AND operation.status = ?
                  AND COALESCE(operation.next_attempt_at, -1) = COALESCE(?, -1)
                  AND operation.last_error_code = ?
                  AND operation.lock_owner IS NULL
                  AND operation.lock_expires_at IS NULL
                  AND operation.fencing_token = ?
             )
             ${stepExistsGuard}
           ON CONFLICT(event_id) DO NOTHING`
        )
        .bind(
          `audit_plugin_provider_${row.plugin_resource_id.slice(-32)}_${claim.fencing_token}`,
          row.environment_id,
          row.operation_id,
          row.plugin_resource_id,
          result.permanent ? 'blocked' : 'failed',
          JSON.stringify({ code: result.code, kind: row.resource_kind }),
          now,
          row.operation_id,
          row.environment_id,
          operationStatus,
          nextAttemptAt,
          result.code,
          claim.fencing_token,
          ...stepExistsParams
        )
    );
    const expectedMutatedRows = resolvedStepKey ? 3 : 2;
    const batchResults = await this.database.batch(statements);
    if (
      batchResults
        .slice(0, expectedMutatedRows)
        .some((item) => Number(item.meta?.changes ?? 0) !== 1)
    ) {
      throw new Error('plugin_resource_provider_projection_mismatch');
    }
    const reflected = await this.database
      .prepare(
        `SELECT resource.provisioning_state,
                operation.status AS operation_status,
                operation.next_attempt_at,
                operation.last_error_code,
                operation.lock_owner,
                operation.fencing_token
           FROM control_resources resource
           JOIN control_operations operation
             ON operation.operation_id = resource.origin_operation_id
            AND operation.environment_id = resource.environment_id
          WHERE resource.resource_id = ?
            AND resource.environment_id = ?
            AND resource.resource_class = 'plugin'
            AND resource.origin_operation_id = ?`
      )
      .bind(row.plugin_resource_id, row.environment_id, row.operation_id)
      .first<{
        provisioning_state: string;
        operation_status: string;
        next_attempt_at: number | null;
        last_error_code: string | null;
        lock_owner: string | null;
        fencing_token: number;
      }>();
    if (
      !reflected ||
      reflected.provisioning_state !== resourceStatus ||
      reflected.operation_status !== operationStatus ||
      (reflected.next_attempt_at ?? null) !== nextAttemptAt ||
      reflected.last_error_code !== result.code ||
      reflected.lock_owner !== null ||
      Number(reflected.fencing_token) !== claim.fencing_token
    ) {
      throw new Error('plugin_resource_provider_projection_mismatch');
    }
  }
}
