import {
  ensureDatabaseAdapter,
  requireDedicatedAdminDatabaseAdapter,
  type DatabaseAdapter,
  type Env,
} from '@authrim/ar-lib-core';
import { resolveBackupTenantDatabaseResources } from '@authrim/ar-lib-core/services/tenant-portability/database-resources';
import { resolveTenantAssignedDatabaseSourcesFromRegistry } from '@authrim/ar-lib-core/services/tenant-database-resolver';
import type { AccountDeletionReassertTarget } from './account-deletion-reassert';
import { resolveFixedBackupDatabaseResources } from '@authrim/ar-lib-core/services/tenant-portability/fixed-database-resources';
import {
  phase8SqliteRestoreTargetRole,
  type Phase8ValidatedSqliteRestoreDataset,
  type Phase8SqliteRestoreTargetRole,
} from '@authrim/ar-lib-core/services/tenant-portability/phase8-restore-targets';
import { readScopedSqliteRestoreSeedFingerprint } from '@authrim/ar-lib-core/services/tenant-portability/scoped-restore-seed';
import { resolveSqliteSnapshotBoundaryBackend } from '@authrim/ar-lib-core/services/tenant-portability/snapshot-boundary-table';
import type { TenantBackupStepContext } from '@authrim/ar-lib-core/services/tenant-portability/operation-executor';
import type { TenantBackupSqliteRestorePlanTarget } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-restore-plan-step';

interface TargetResource {
  resourceId: string;
  provisioningId: string;
  database: DatabaseAdapter;
}

function invalid(): never {
  throw new Error('backup_production_restore_target_invalid');
}

function recordedSeedFingerprint(
  value: unknown,
  expected: { targetId: string; resourceId: string; provisioningId: string }
): string {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const row = value as Record<string, unknown>;
  if (
    Object.keys(row).sort().join(',') !==
      'kind,provisioningId,resourceId,seedFingerprint,targetId,version' ||
    row.version !== 1 ||
    row.kind !== 'sqlite-restore-target' ||
    row.targetId !== expected.targetId ||
    row.resourceId !== expected.resourceId ||
    row.provisioningId !== expected.provisioningId ||
    typeof row.seedFingerprint !== 'string' ||
    !/^[a-f0-9]{64}$/.test(row.seedFingerprint)
  )
    invalid();
  return row.seedFingerprint;
}

/** Resolve setup-provisioned bindings while the tenant is still unavailable to public runtime. */
export function createProductionTenantBackupRestoreTargets(input: { env: Env; tenantKey: string }) {
  const { env, tenantKey } = input;
  const platform = ensureDatabaseAdapter(env.DB, 'tenant-backup-restore-platform');
  const admin = requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup');
  const resolve = async (context: TenantBackupStepContext) => {
    const resources = await resolveBackupTenantDatabaseResources(env, {
      tenantId: context.lease.tenantId,
      roles: ['tenant_core', 'tenant_pii'],
      signal: context.signal,
    });
    const fixed = resolveFixedBackupDatabaseResources(env, ['DB_ADMIN'])[0] ?? invalid();
    const byRole = new Map<Phase8SqliteRestoreTargetRole, TargetResource>();
    byRole.set('admin', {
      resourceId: fixed.databaseId,
      provisioningId: `setup:admin:${fixed.databaseId}`,
      database: fixed.database,
    });
    for (const resource of resources) {
      for (const assignment of resource.assignments) {
        const role = assignment.dataRole as Phase8SqliteRestoreTargetRole;
        if (!['tenant_core/default', 'tenant_core/users', 'tenant_pii'].includes(role)) continue;
        if (byRole.has(role)) invalid();
        byRole.set(role, {
          resourceId: resource.databaseId,
          provisioningId: `setup:${assignment.assignmentGeneration}:${resource.databaseId}`,
          database: resource.database,
        });
      }
    }
    return byRole;
  };
  const assertUnpublished = async (context: TenantBackupStepContext) => {
    context.signal.throwIfAborted();
    const platformTenant = await platform.queryOne<{ lifecycle_state: string }>(
      'SELECT lifecycle_state FROM tenants WHERE id=?',
      [context.lease.tenantId]
    );
    if (platformTenant?.lifecycle_state !== 'provisioning') invalid();
    const targets = await resolve(context);
    const core = targets.get('tenant_core/default') ?? invalid();
    const tenant = await core.database.queryOne<{ lifecycle_state: string }>(
      'SELECT lifecycle_state FROM tenants WHERE id=?',
      [context.lease.tenantId]
    );
    if (tenant && tenant.lifecycle_state !== 'provisioning') invalid();
    context.signal.throwIfAborted();
  };
  const plan = async (
    context: TenantBackupStepContext,
    datasets: readonly Phase8ValidatedSqliteRestoreDataset[]
  ): Promise<readonly TenantBackupSqliteRestorePlanTarget[]> => {
    await assertUnpublished(context);
    const resources = await resolve(context);
    const grouped = new Map<
      string,
      {
        resource: TargetResource;
        roles: Phase8SqliteRestoreTargetRole[];
        datasets: Phase8ValidatedSqliteRestoreDataset[];
      }
    >();
    for (const dataset of datasets) {
      const role = phase8SqliteRestoreTargetRole(dataset.policy.dataset);
      const resource = resources.get(role) ?? invalid();
      const current = grouped.get(resource.resourceId) ?? { resource, roles: [], datasets: [] };
      if (!current.roles.includes(role)) current.roles.push(role);
      current.datasets.push(dataset);
      grouped.set(resource.resourceId, current);
    }
    return [...grouped.values()].map(({ resource, roles, datasets: targetDatasets }) => {
      const targetId = `${context.lease.operationId}:${resource.resourceId}`;
      const initialized = () => ({
        targetId,
        ...resource,
        ...(roles.includes('admin')
          ? {
              readSeedFingerprint: (admission: () => Promise<void>) =>
                readScopedSqliteRestoreSeedFingerprint({
                  database: resource.database,
                  policies: targetDatasets.map(({ policy }) => policy),
                  tenantId: context.lease.tenantId,
                  tenantKey,
                  assertAdmission: admission,
                }),
            }
          : {}),
      });
      return {
        targetId,
        resourceId: resource.resourceId,
        provisioningId: resource.provisioningId,
        datasets: targetDatasets,
        initialize: async () => initialized(),
        assertProvisioningOwnership: () => assertUnpublished(context),
      };
    });
  };
  return {
    admin,
    platform,
    plan,
    assertUnpublished,
    /** A retry may observe the platform half committed; only this operation's sealed target admits it. */
    async assertActivationReady(context: TenantBackupStepContext, planDigest: string) {
      if (context.operation.phase !== 'activate_restore' || !/^[a-f0-9]{64}$/.test(planDigest))
        invalid();
      const targets = await resolve(context);
      const core = targets.get('tenant_core/default') ?? invalid();
      const users = targets.get('tenant_core/users') ?? invalid();
      const usersBackend = await resolveSqliteSnapshotBoundaryBackend(users.database);
      const [platformRow, coreRow, receipt] = await Promise.all([
        platform.queryOne<{ lifecycle_state: string }>(
          'SELECT lifecycle_state FROM tenants WHERE id=?',
          [context.lease.tenantId],
          { consistencyClass: 'primary_required' }
        ),
        core.database.queryOne<{ lifecycle_state: string }>(
          'SELECT lifecycle_state FROM tenants WHERE id=?',
          [context.lease.tenantId],
          { consistencyClass: 'primary_required' }
        ),
        usersBackend.mode === 'consolidated'
          ? users.database
              .queryOne<{
                metadata_json: string;
              }>(
                `SELECT metadata_json FROM "${usersBackend.table}" WHERE boundary_id=? AND boundary_kind='restore_target' AND tenant_id=? AND operation_id=? AND resource_id=? AND state='sealed'`,
                [
                  `${context.lease.operationId}:${users.resourceId}`,
                  context.lease.tenantId,
                  context.lease.operationId,
                  users.resourceId,
                ],
                { consistencyClass: 'primary_required' }
              )
              .then((row) => {
                if (!row) return null;
                try {
                  const parsed = JSON.parse(row.metadata_json) as { plan_digest?: string };
                  return parsed.plan_digest === planDigest ? { owned: 1 } : null;
                } catch {
                  return null;
                }
              })
          : users.database.queryOne(
              `SELECT 1 AS owned FROM tenant_backup_restore_targets WHERE id=? AND tenant_id=? AND operation_id=? AND resource_id=? AND plan_digest=? AND state='sealed'`,
              [
                `${context.lease.operationId}:${users.resourceId}`,
                context.lease.tenantId,
                context.lease.operationId,
                users.resourceId,
                planDigest,
              ],
              { consistencyClass: 'primary_required' }
            ),
      ]);
      if (
        !receipt ||
        !platformRow ||
        !coreRow ||
        !['provisioning', 'active'].includes(platformRow.lifecycle_state) ||
        !['provisioning', 'active'].includes(coreRow.lifecycle_state) ||
        (platformRow.lifecycle_state === 'provisioning' && coreRow.lifecycle_state === 'active')
      )
        invalid();
      context.signal.throwIfAborted();
    },
    async resolveTarget(
      context: TenantBackupStepContext,
      resourceId: string,
      provisioningId: string
    ) {
      const resources = await resolve(context);
      const matches = [
        ...new Map(
          [...resources.values()]
            .filter(
              (resource) =>
                resource.resourceId === resourceId && resource.provisioningId === provisioningId
            )
            .map((resource) => [`${resource.resourceId}:${resource.provisioningId}`, resource])
        ).values(),
      ];
      if (matches.length !== 1) invalid();
      const resource = matches[0];
      const targetId = `${context.lease.operationId}:${resourceId}`;
      return {
        targetId,
        ...resource,
        // Provisioning pins the seed before the plan is sealed. Once sealed, reopening trusts only
        // that server-owned receipt plus the exact resource identity and the live unpublished guard.
        // This avoids treating backup receipts and permitted background operational rows as seed
        // drift while the restore is in progress.
        readSeedFingerprint: async (admission: () => Promise<void>) => {
          await admission();
          const rows = await admin.query<{ payload_json: string }>(
            `SELECT i.payload_json FROM tenant_backup_operation_datasets i
                   JOIN tenant_backup_operation_datasets h
                     ON h.entry_kind='restore_plan_head' AND h.operation_id=i.operation_id AND h.tenant_id=i.tenant_id
                   WHERE i.entry_kind='restore_plan_item' AND i.operation_id=? AND i.tenant_id=?
                     AND h.state='sealed' AND i.dataset_id=?`,
            [context.lease.operationId, context.lease.tenantId, `restore-target:${targetId}`]
          );
          if (rows.length !== 1) invalid();
          const seedFingerprint = recordedSeedFingerprint(JSON.parse(rows[0].payload_json), {
            targetId,
            resourceId,
            provisioningId,
          });
          await admission();
          return seedFingerprint;
        },
      };
    },
    async databaseForRole(context: TenantBackupStepContext, role: Phase8SqliteRestoreTargetRole) {
      return (await resolve(context)).get(role)?.database ?? invalid();
    },
    /**
     * The restore's explicit stores and route for the deletion reassert (the target set this
     * restore writes, never env routing: the tenant is unpublished). The route targets and the
     * residency policy come from the same signed registry assignments.
     */
    async reassertTarget(context: TenantBackupStepContext): Promise<AccountDeletionReassertTarget> {
      const targets = await resolve(context);
      const routed: AccountDeletionReassertTarget['targets'] = [];
      const policies = new Set<string>();
      for (const role of ['tenant_core', 'tenant_pii'] as const) {
        context.signal.throwIfAborted();
        const stores = await resolveTenantAssignedDatabaseSourcesFromRegistry(env, {
          tenantId: context.lease.tenantId,
          role,
          maxStores: 64,
          concurrency: 4,
        });
        for (const store of stores) {
          if (store.dataRole !== 'tenant_core/users' && store.dataRole !== 'tenant_pii') continue;
          policies.add(store.residencyPolicyId);
          routed.push({
            dataRole: store.dataRole,
            residencyPartition: store.residencyPartition,
            shardId: store.shardId,
            bindingRef: store.bindingRef,
            requiredBindingRouteGeneration: store.bindingRouteGeneration,
          });
        }
      }
      const [residencyPolicyId] = [...policies];
      if (
        policies.size !== 1 ||
        !residencyPolicyId ||
        routed.length !== 2 ||
        new Set(routed.map((entry) => entry.dataRole)).size !== 2
      )
        invalid();
      const database = (role: Phase8SqliteRestoreTargetRole) =>
        targets.get(role)?.database ?? invalid();
      return {
        stores: {
          core: database('tenant_core/users'),
          pii: database('tenant_pii'),
          admin: database('admin'),
          metadata: database('tenant_core/default'),
        },
        residencyPolicyId,
        targets: routed,
      };
    },
  };
}
