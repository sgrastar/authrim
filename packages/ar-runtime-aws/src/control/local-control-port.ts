import {
  assertControlPlaneRecordIsSecretFree,
  readReleaseMigrationRolloutStatus,
  resolveAdminApiMode,
  type ControlReadPort,
  type ControlReleaseRolloutStatus,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { TenantBackupMutationAdmission } from '@authrim/ar-lib-core/services/tenant-portability/mutation-admission';

/** The environment id pattern Control's RPC entry accepts from its callers. */
const ENVIRONMENT_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/u;
const COMPLETED_PERMIT_RETENTION_MS = 24 * 60 * 60 * 1000;
const PERMIT_PRUNE_BATCH_LIMIT = 500;

export interface LocalControlReadPort {
  getReleaseMigrationRolloutStatus(): Promise<ControlReleaseRolloutStatus>;
}

export interface LocalControlMaintenancePort extends LocalControlReadPort {
  acquireTenantBackupMutationPermit(input: {
    tenantId: string;
    permitId: string;
    background?: true;
  }): Promise<{ admitted: boolean }>;
  completeTenantBackupMutationPermit(input: { tenantId: string; permitId: string }): Promise<void>;
  acquireEnvironmentBackupMutationPermit(input: {
    permitId: string;
    background?: true;
  }): Promise<{ admitted: boolean }>;
  completeEnvironmentBackupMutationPermit(input: { permitId: string }): Promise<void>;
}

/**
 * The in-process Control read surface for an AWS composition root, which will pass it where the
 * Cloudflare runtime binds `env.CONTROL`. It is never exposed over HTTP and issues no writes.
 */
export function createLocalControlReadPort(options: {
  database: ControlReadPort;
  environmentId: string;
}): LocalControlReadPort {
  const { database, environmentId } = options;
  if (typeof environmentId !== 'string' || !ENVIRONMENT_ID_PATTERN.test(environmentId)) {
    throw new Error('local_control_environment_id_invalid');
  }
  return {
    async getReleaseMigrationRolloutStatus() {
      const result = await readReleaseMigrationRolloutStatus(database, environmentId);
      assertControlPlaneRecordIsSecretFree(result);
      return result;
    },
  };
}

/**
 * The in-process Control surface for `AdminTaskFunction` over `<control database>_maintenance`:
 * adds `TenantBackupMutationAdmission` permits so shared background maintenance jobs
 * (`runLogIcebergScheduledMaintenance`, `runRetentionMaintenance`, `eraseLogIcebergSubject`) run
 * unmodified while respecting backup/DR hold boundaries.
 */
export function createLocalControlMaintenancePort(options: {
  database: DatabaseAdapter;
  environmentId: string;
  nowMs?: () => number;
}): LocalControlMaintenancePort {
  const readPort = createLocalControlReadPort(options);
  const clock = options.nowMs ?? Date.now;
  const admission = new TenantBackupMutationAdmission(
    options.database,
    options.environmentId,
    false
  );
  return {
    ...readPort,
    async acquireTenantBackupMutationPermit(input) {
      const admitted = await admission.acquire(input.tenantId, input.permitId, clock(), {
        ...(input.background ? { background: true } : {}),
      });
      return { admitted };
    },
    async completeTenantBackupMutationPermit(input) {
      await admission.complete(input.tenantId, input.permitId, clock());
    },
    async acquireEnvironmentBackupMutationPermit(input) {
      const admitted = await admission.acquireEnvironment(input.permitId, clock(), {
        ...(input.background ? { background: true } : {}),
      });
      return { admitted };
    },
    async completeEnvironmentBackupMutationPermit(input) {
      await admission.completeEnvironment(input.permitId, clock());
    },
  };
}

/**
 * Prunes completed or expired (> 24 h) `mutation_permit` rows from `control_backup_boundaries` so
 * periodic background maintenance permits do not accumulate unboundedly.
 */
export async function pruneLocalControlBackupPermits(options: {
  database: DatabaseAdapter;
  environmentId: string;
  nowMs?: number;
}): Promise<number> {
  if (
    typeof options.environmentId !== 'string' ||
    !ENVIRONMENT_ID_PATTERN.test(options.environmentId)
  ) {
    throw new Error('local_control_environment_id_invalid');
  }
  const cutoff = (options.nowMs ?? Date.now()) - COMPLETED_PERMIT_RETENTION_MS;
  const result = await options.database.execute(
    `DELETE FROM control_backup_boundaries
      WHERE boundary_id IN (
        SELECT boundary_id
          FROM control_backup_boundaries
         WHERE environment_id = ?
           AND boundary_kind = 'mutation_permit'
           AND (
             (state = 'completed' AND completed_at IS NOT NULL AND completed_at < ?)
             OR created_at < ?
           )
         LIMIT ?
      )`,
    [options.environmentId, cutoff, cutoff, PERMIT_PRUNE_BATCH_LIMIT]
  );
  return result.rowsAffected ?? 0;
}

/** A Control database with no rollout recorded: every read finds nothing. */
const EMPTY_CONTROL_DATABASE: ControlReadPort = {
  queryOne: () => Promise.resolve(null),
  query: () => Promise.resolve([]),
};

/**
 * The Control read surface for a deployment that has no Control database yet. It answers what the
 * shared read answers for empty rollout tables: no release is being rolled out.
 *
 * That answer lets administrative writes through the release rollout fence, so it is only safe
 * where the Admin API takes no writes at all. It can therefore only be built for a read-only
 * deployment (`ADMIN_API_MODE=read_only`); anywhere else it throws, and the composition must use
 * `createLocalControlReadPort` over a real Control database.
 */
export function createNoRolloutControlReadPort(options: {
  env: Pick<Env, 'ADMIN_API_MODE'>;
}): LocalControlReadPort {
  if (resolveAdminApiMode(options.env) !== 'read_only') {
    throw new Error('local_control_no_rollout_requires_read_only_admin_api');
  }
  return {
    // The environment id only selects rows, and there are none to select.
    getReleaseMigrationRolloutStatus: () =>
      readReleaseMigrationRolloutStatus(EMPTY_CONTROL_DATABASE, 'no-control-database'),
  };
}
