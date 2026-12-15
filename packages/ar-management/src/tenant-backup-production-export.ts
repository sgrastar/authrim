import {
  requireDedicatedAdminDatabaseAdapter,
  type DatabaseAdapter,
  type Env,
  putTenantExistsCache,
} from '@authrim/ar-lib-core';
import { resolveBackupTenantDatabaseResources } from '@authrim/ar-lib-core/services/tenant-portability/database-resources';
import { resolveFixedBackupDatabaseResources } from '@authrim/ar-lib-core/services/tenant-portability/fixed-database-resources';
import { portableLinkedIdentityTokens } from '@authrim/ar-lib-core/services/tenant-portability/portable-linked-identity-tokens';
import { portableOperationalLogDetail } from '@authrim/ar-lib-core/services/tenant-portability/portable-operational-log-detail';
import { portablePiiLogValues } from '@authrim/ar-lib-core/services/tenant-portability/portable-pii-log-values';
import { portableTotpSecret } from '@authrim/ar-lib-core/services/tenant-portability/portable-totp-secret';
import type { TenantBackupStepContext } from '@authrim/ar-lib-core/services/tenant-portability/operation-executor';
import { TenantBackupExecutionInventory } from '@authrim/ar-lib-core/services/tenant-portability/execution-inventory';
import {
  assertSamlDrWriterCoverage,
  runSamlDrCoveredOperation,
} from '@authrim/ar-lib-core/services/tenant-portability/saml-dr-writer';
import { runTenantBackupImportOperationStep } from './tenant-backup-import-dispatcher';
import { resolveInstalledSqliteDatasets } from '@authrim/ar-lib-core/services/tenant-portability/installed-sqlite-datasets';
import { PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS } from '@authrim/ar-lib-core/services/tenant-portability/phase8-sqlite-modules';
import { phase8SqliteRestoreTargetRole } from '@authrim/ar-lib-core/services/tenant-portability/phase8-restore-targets';
import type { PortableSqliteRow } from '@authrim/ar-lib-core/services/tenant-portability/sqlite-dataset-inspector';
import { createTenantBackupDirectorySecretPorts } from './tenant-backup-directory-secrets-port';
import { createTenantBackupKeyManagerSnapshotPort } from './tenant-backup-key-manager-port';
import { createTenantBackupLogicalPlacementPorts } from './tenant-backup-logical-placement-port';
import {
  TENANT_BACKUP_KEY_MANAGER_RESOURCE_ID,
  tenantBackupRecordSnapshotIdForInventory,
  type Phase5RecordSnapshotPort,
} from './tenant-backup-phase5-adapter';
import {
  createPhase8TenantBackupInstalledAdapter,
  type Phase8InstalledAdapterPorts,
} from './tenant-backup-phase8-adapter';
import { loadPhase8InstalledSqlitePlan } from './tenant-backup-phase8-plan-loader';
import { createTenantBackupPiiLogTransformPort } from './tenant-backup-pii-log-port';
import { createTenantBackupPluginConfigurationPorts } from './tenant-backup-plugin-configuration-port';
import { createTenantBackupPublicAssetPorts } from './tenant-backup-public-assets-port';
import { createTenantBackupR2ObjectSnapshotPorts } from './tenant-backup-r2-object-snapshot-port';
import { createTenantBackupIcebergLogSnapshotPorts } from './tenant-backup-iceberg-log-snapshot-port';
import { createTenantBackupSamlPorts } from './tenant-backup-saml-port';
import type { TenantBackupInstalledOperationAdapter } from './tenant-backup-operation-dispatcher';
import { createProductionTenantBackupRestoreTargets } from './tenant-backup-production-restore-targets';
import {
  accountDeletionReassertPortsFromEnv,
  reassertAccountDeletionsPage,
} from './account-deletion-reassert';
import { createProductionGuestRestoreAuthority } from './tenant-backup-guest-authority-production';
import { createTenantBackupImportDiscard } from './tenant-backup-import-discard';
import { assertIdentityMappingHistoryBoundaryReady } from './identity-mapping-history-maintenance';
import { createProductionSamlDrSnapshotSources } from './tenant-backup-saml-dr-production-source';
import {
  createTenantBackupSamlDrSupplementPort,
  withSamlDrSupplementExport,
} from './tenant-backup-saml-dr-supplement';
import { ensureDatabaseAdapter } from '@authrim/ar-lib-core';
import {
  activateProvisionedTenantLifecycle,
  resolveActiveTenantRuntimeRouteObservation,
} from './admin-tenants';

function unavailable(): never {
  throw new Error('backup_import_restore_target_unavailable');
}

const ENVIRONMENT_LOCAL_SYSTEM_CLIENT_DESCRIPTIONS = new Set([
  'System-managed public OAuth client used by the built-in Authrim Login UI.',
  'System-managed confidential client used by Authrim for downstream grant introspection.',
]);

function portableText(rowJson: string, column: string): string {
  const row = JSON.parse(rowJson) as Record<string, readonly [string, string | null]>;
  const value = row[column];
  if (value?.[0] !== 'text' || value[1] === null || !value[1])
    throw new Error('backup_system_client_row_invalid');
  return value[1];
}

function portableOptionalText(rowJson: string, column: string): string | null {
  const row = JSON.parse(rowJson) as Record<string, readonly [string, string | null]>;
  const value = row[column];
  if (!value || value[0] === 'null') return null;
  if (value[0] !== 'text') throw new Error('backup_system_client_row_invalid');
  return value[1];
}

/** Keep setup-owned clients local to the environment that generated their IDs and secrets. */
export async function isEnvironmentLocalSystemClientRow(
  database: Pick<DatabaseAdapter, 'queryOne'>,
  datasetId: string,
  rowJson: string
): Promise<boolean> {
  if (datasetId === 'core.oauth_clients')
    return ENVIRONMENT_LOCAL_SYSTEM_CLIENT_DESCRIPTIONS.has(
      portableOptionalText(rowJson, 'description') ?? ''
    );
  if (datasetId !== 'core.web_origin_registry') return false;
  const row = await database.queryOne<{ description: string }>(
    'SELECT description FROM oauth_clients WHERE tenant_id=? AND client_id=?',
    [portableText(rowJson, 'tenant_id'), portableText(rowJson, 'client_id')]
  );
  return ENVIRONMENT_LOCAL_SYSTEM_CLIENT_DESCRIPTIONS.has(row?.description ?? '');
}

async function resolveTenantKey(env: Env, context: TenantBackupStepContext): Promise<string> {
  const resources = await resolveBackupTenantDatabaseResources(env, {
    tenantId: context.lease.tenantId,
    roles: ['tenant_core'],
    signal: context.signal,
  });
  const canonical = resources.filter(({ assignments }) =>
    assignments.some(({ dataRole }) => dataRole === 'tenant_core/default')
  );
  if (canonical.length !== 1) throw new Error('backup_phase8_tenant_key');
  const rows = await canonical[0].database.query<{ tenant_key: string }>(
    'SELECT tenant_key FROM tenants WHERE id=?',
    [context.lease.tenantId]
  );
  const tenantKey = rows.length === 1 ? rows[0]?.tenant_key : null;
  if (!tenantKey || tenantKey.length > 256) throw new Error('backup_phase8_tenant_key');
  return tenantKey;
}

async function resolveRestoreTenantKey(
  env: Env,
  context: TenantBackupStepContext
): Promise<string> {
  // A cancelling import may be resumed after its discard already marked the tenant deleted.
  const lifecycleStates =
    context.operation.state === 'cancelling'
      ? ['provisioning', 'active', 'deleted']
      : context.operation.phase === 'activate_restore'
        ? ['provisioning', 'active']
        : [context.operation.phase === 'verify_restore_activation' ? 'active' : 'provisioning'];
  const row = await ensureDatabaseAdapter(env.DB, 'tenant-backup-restore-platform').queryOne<{
    tenant_key: string;
  }>(
    `SELECT tenant_key FROM tenants WHERE id=? AND lifecycle_state IN (${lifecycleStates
      .map(() => '?')
      .join(',')})`,
    [context.lease.tenantId, ...lifecycleStates]
  );
  if (!row?.tenant_key || row.tenant_key.length > 256) throw new Error('backup_phase8_tenant_key');
  return row.tenant_key;
}

async function loadCancellationInventoryDigest(
  env: Env,
  context: TenantBackupStepContext,
  now: () => number
): Promise<string> {
  const timestamp = now();
  if (!Number.isSafeInteger(timestamp) || timestamp < 0)
    throw new Error('backup_production_export_clock');
  const database = requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup');
  const row = await database.queryOne<{ chain_digest: string }>(
    `SELECT e.digest_sha256 AS chain_digest FROM tenant_backup_operation_datasets e
     JOIN tenant_backup_operations o ON o.id=e.operation_id AND o.tenant_id=e.tenant_id
     WHERE e.entry_kind='execution_inventory_head'
     AND o.id=? AND o.tenant_id=? AND o.kind=? AND o.state='cancelling'
     AND o.lease_owner=? AND o.fencing_token=? AND o.lease_expires_at>? AND o.updated_at<=?
     AND e.state='sealed'`,
    [
      context.lease.operationId,
      context.lease.tenantId,
      context.operation.kind,
      context.lease.owner,
      context.lease.fencingToken,
      timestamp,
      timestamp,
    ]
  );
  if (!row || !/^[a-f0-9]{64}$/.test(row.chain_digest))
    throw new Error('backup_production_export_cleanup_fenced');
  return row.chain_digest;
}

function validatePhase8Envelope(datasetId: string, row: PortableSqliteRow): Promise<void> {
  if (datasetId === 'core.totp_credentials') portableTotpSecret(row);
  else if (datasetId === 'core.core_audit_events') {
    if (row.reason_detail_encrypted?.[0] !== 'null' || row.encryption_key_version?.[0] !== 'null') {
      portableOperationalLogDetail(row);
    }
  } else if (datasetId === 'pii.linked_identities') portableLinkedIdentityTokens(row);
  else if (datasetId === 'pii.pii_audit_events') portablePiiLogValues(row);
  return Promise.resolve();
}

async function resolveRecordedDatabase(
  env: Env,
  context: TenantBackupStepContext,
  resourceId: string
): Promise<{ resourceId: string; database: DatabaseAdapter }> {
  const tenant = await resolveBackupTenantDatabaseResources(env, {
    tenantId: context.lease.tenantId,
    roles: ['tenant_core', 'tenant_pii'],
    signal: context.signal,
  });
  const fixed = resolveFixedBackupDatabaseResources(env, ['DB_ADMIN']);
  const matches = [
    ...tenant.filter(({ databaseId }) => databaseId === resourceId).map(({ database }) => database),
    ...fixed.filter(({ databaseId }) => databaseId === resourceId).map(({ database }) => database),
  ];
  if (matches.length !== 1) throw new Error('backup_production_export_source_unavailable');
  return { resourceId, database: matches[0] };
}

/**
 * Install the complete Phase 8 export/import surface from deployed bindings and pinned resources.
 */
export async function createProductionTenantBackupExportAdapter(
  env: Env,
  context: TenantBackupStepContext,
  now: () => number = Date.now
): Promise<TenantBackupInstalledOperationAdapter> {
  let activeContext = context;
  const currentContext = () => activeContext;
  const importing = context.operation?.kind === 'import';
  const samlDrEnabled = !importing && env.ENABLE_SAML_DR_EXPORT === 'true';
  if (
    samlDrEnabled &&
    context.operation?.state !== 'cancelling' &&
    context.operation?.state !== 'failed'
  ) {
    // A feature flag selects the extension; only the authoritative writer contract admits it.
    // Cancellation never needs writer admission to release an already captured source plan.
    await assertSamlDrWriterCoverage(env, context.lease.tenantId, context.signal);
  }
  const tenantKey = importing
    ? await resolveRestoreTenantKey(env, context)
    : await resolveTenantKey(env, context);
  const saml = createTenantBackupSamlPorts(env);
  const directory = createTenantBackupDirectorySecretPorts(env);
  const assets = createTenantBackupPublicAssetPorts(env);
  const plugins = createTenantBackupPluginConfigurationPorts(env);
  const placement = createTenantBackupLogicalPlacementPorts(env);
  const keyManager = createTenantBackupKeyManagerSnapshotPort(env);
  const r2Snapshots = createTenantBackupR2ObjectSnapshotPorts({
    env,
    assertSource: async () => {},
  });
  const icebergLogs = createTenantBackupIcebergLogSnapshotPorts({
    env,
    tenantKey,
    now,
    assertSourceDdlHeld: async () => assertSources(),
    resolveCoreSource: async (value) => {
      const resources = await resolveBackupTenantDatabaseResources(env, {
        tenantId: value.context.lease.tenantId,
        roles: ['tenant_core'],
        signal: value.context.signal,
      });
      const core = resources.filter((resource) =>
        resource.assignments.some((assignment) => assignment.dataRole === 'tenant_core/default')
      );
      if (core.length !== 1) throw new Error('backup_iceberg_core_source_unavailable');
      return { resourceId: core[0].databaseId, database: core[0].database };
    },
    resolveAdminSource: async () => {
      const [admin] = resolveFixedBackupDatabaseResources(env, ['DB_ADMIN']);
      if (!admin) throw new Error('backup_iceberg_admin_source_unavailable');
      return { resourceId: admin.databaseId, database: admin.database };
    },
  });
  const records: Phase5RecordSnapshotPort[] = [
    saml.saml,
    directory.directorySecrets,
    assets.publicAssets,
    assets.userAvatars,
    plugins.pluginConfiguration,
    placement.logicalPlacement,
    r2Snapshots.artifactObjects,
    r2Snapshots.logArchiveObjects,
    icebergLogs.records,
  ];
  // Reuse the immutable installed plan within one leased slice. Export policy comes from the
  // sealed, lease-bound inventory; import still inspects the newly provisioned target schemas.
  let planned: ReturnType<typeof loadPhase8InstalledSqlitePlan> | null = null;
  const plan = () =>
    (planned ??= importing
      ? loadPhase8InstalledSqlitePlan(env, currentContext(), now)
      : resolveInstalledSqliteDatasets({
          inventory: new TenantBackupExecutionInventory(
            requireDedicatedAdminDatabaseAdapter(env, 'tenant-backup'),
            currentContext().lease,
            now
          ),
          lease: currentContext().lease,
          registrations: PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS,
        }));
  const samlDr = samlDrEnabled
    ? createTenantBackupSamlDrSupplementPort({
        env,
        now,
        sources: createProductionSamlDrSnapshotSources({ env, loadPlanned: plan, now }),
      })
    : undefined;
  if (samlDr) records.push(samlDr);
  let sourceAssertion: Promise<void> | null = null;
  const assertSources = () =>
    (sourceAssertion ??= (async () => {
      if ((await resolveTenantKey(env, currentContext())) !== tenantKey)
        throw new Error('backup_phase8_tenant_key_changed');
      await plan();
    })());
  const piiLog = createTenantBackupPiiLogTransformPort(env, async () => unavailable());
  const restore = importing ? createProductionTenantBackupRestoreTargets({ env, tenantKey }) : null;
  const guestAuthority = importing
    ? createProductionGuestRestoreAuthority(env, now, currentContext)
    : null;
  // A cancelled or permanently failed import that already wrote discards its restored tenant.
  const discard = restore
    ? createTenantBackupImportDiscard({
        env,
        tenantKey,
        platform: restore.platform,
        resolveCoreDefault: (cleanupContext) =>
          restore.databaseForRole(cleanupContext, 'tenant_core/default'),
        now,
      })
    : null;
  let routedResources: ReturnType<typeof resolveBackupTenantDatabaseResources> | null = null;
  const loadRoutedResources = () =>
    (routedResources ??= resolveBackupTenantDatabaseResources(env, {
      tenantId: currentContext().lease.tenantId,
      roles: ['tenant_core', 'tenant_pii'],
      signal: currentContext().signal,
    }));
  const assertInstalled = async () => {
    await plan();
    if (importing) {
      await restore?.databaseForRole(currentContext(), 'tenant_core/default');
      if (currentContext().operation.state === 'running')
        await guestAuthority?.enabled(currentContext());
    } else if ((await resolveTenantKey(env, currentContext())) !== tenantKey)
      throw new Error('backup_phase8_tenant_key_changed');
  };
  const installed = createPhase8TenantBackupInstalledAdapter({
    env,
    loadPlanned: plan,
    now,
    ports: {
      ...(guestAuthority ? { guestAuthority } : {}),
      tenantKey,
      icebergLogs,
      async allowSqliteSource(rowInput) {
        if (importing) unavailable();
        const registration = PHASE8_CUMULATIVE_SQLITE_DATASET_REGISTRATIONS.find(
          ({ dataset }) => dataset.id === rowInput.datasetId
        );
        if (!registration) throw new Error('backup_phase8_source_role_missing');
        const role = phase8SqliteRestoreTargetRole(registration.dataset);
        if (role === 'admin') {
          const [admin] = resolveFixedBackupDatabaseResources(env, ['DB_ADMIN']);
          return admin?.databaseId === rowInput.resourceId;
        }
        const resource = (await loadRoutedResources()).find(
          ({ databaseId }) => databaseId === rowInput.resourceId
        );
        if (!resource) throw new Error('backup_phase8_source_role_missing');
        if (!resource.assignments.some(({ dataRole }) => dataRole === role)) return false;
        return !(await isEnvironmentLocalSystemClientRow(
          resource.database,
          rowInput.datasetId,
          rowInput.rowJson
        ));
      },
      export: {
        async prepareSources(context) {
          await assertSources();
          return icebergLogs.prepareSources(context);
        },
        assertSources: async () => assertSources(),
        assertBoundaryReady: async () => {
          await assertSources();
          await assertIdentityMappingHistoryBoundaryReady(env, currentContext().lease.tenantId);
        },
        // Unsettled receipts can appear and then settle again, so passing before admission and
        // after release does not prove the held state. Every writer takes a mutation permit, so
        // one check inside the hold sees exactly the state the snapshot captures.
        assertHeldInvariants: async () =>
          assertIdentityMappingHistoryBoundaryReady(env, currentContext().lease.tenantId),
      },
      // The same scheduler handles both kinds. Each callback remains fail closed when invoked for
      // the wrong operation kind, so an export can never acquire a restore target.
      import: {
        assertSources: async () => (importing ? assertInstalled() : unavailable()),
        planRestoreTargets: async (restoreContext, datasets) =>
          restore ? restore.plan(restoreContext, datasets) : unavailable(),
        resolveRestoreTarget: async (restoreContext, resourceId, provisioningId) =>
          restore
            ? restore.resolveTarget(restoreContext, resourceId, provisioningId)
            : unavailable(),
        async reassertDeletions(restoreContext, _planDigest, cursor) {
          if (!restore) unavailable();
          await restore.assertUnpublished(restoreContext);
          const target = await restore.reassertTarget(restoreContext);
          const page = await reassertAccountDeletionsPage({
            tenantId: restoreContext.lease.tenantId,
            target,
            cursor,
            portsFor: (userId) =>
              accountDeletionReassertPortsFromEnv(env, {
                tenantId: restoreContext.lease.tenantId,
                userId,
                stores: target.stores,
              }),
          });
          await restore.assertUnpublished(restoreContext);
          return { cursor: page.cursor, done: page.done };
        },
        async prepareActivation(restoreContext) {
          if (!restore) unavailable();
          await restore.assertUnpublished(restoreContext);
          if (!env.CONTROL?.publishTenantBackupRuntimeState) unavailable();
          await env.CONTROL.publishTenantBackupRuntimeState();
          await restore.assertUnpublished(restoreContext);
        },
        async activate(restoreContext, planDigest, admission) {
          if (!restore) unavailable();
          const mutationEnv = admission?.scopedEnv ?? env;
          const activationRestore = admission
            ? createProductionTenantBackupRestoreTargets({ env: mutationEnv, tenantKey })
            : restore;
          if (admission) await activationRestore.assertActivationReady(restoreContext, planDigest);
          else await activationRestore.assertUnpublished(restoreContext);
          await admission?.assertHeld();
          await activateProvisionedTenantLifecycle({
            platformAdapter: activationRestore.platform,
            tenantAdapter: await activationRestore.databaseForRole(
              restoreContext,
              'tenant_core/default'
            ),
            tenantId: restoreContext.lease.tenantId,
            now: Math.floor(now() / 1000),
            ...(admission ? { admissionDeadlineMs: admission.deadlineAt } : {}),
          });
          await admission?.assertHeld();
          await putTenantExistsCache(mutationEnv.AUTHRIM_CONFIG, restoreContext.lease.tenantId);
          await resolveActiveTenantRuntimeRouteObservation(
            mutationEnv,
            restoreContext.lease.tenantId
          );
        },
        async verifyActivation(restoreContext) {
          if (!restore) unavailable();
          const [platformRow, tenantRow] = await Promise.all([
            restore.platform.queryOne<{ lifecycle_state: string }>(
              'SELECT lifecycle_state FROM tenants WHERE id=?',
              [restoreContext.lease.tenantId]
            ),
            restore
              .databaseForRole(restoreContext, 'tenant_core/default')
              .then((database) =>
                database.queryOne<{ lifecycle_state: string }>(
                  'SELECT lifecycle_state FROM tenants WHERE id=?',
                  [restoreContext.lease.tenantId]
                )
              ),
          ]);
          if (platformRow?.lifecycle_state !== 'active' || tenantRow?.lifecycle_state !== 'active')
            unavailable();
          await resolveActiveTenantRuntimeRouteObservation(env, restoreContext.lease.tenantId);
        },
        assertUnpublishedTarget: async (restoreContext) =>
          restore ? restore.assertUnpublished(restoreContext) : unavailable(),
      },
      otherStores: (importing
        ? {
            phase4: {
              importKeyManager: (value, snapshot) => keyManager.importKeyManager(value, snapshot),
              verifyKeyManager: (value, snapshot) => keyManager.verifyKeyManager(value, snapshot),
              validateSamlBundle: (bundle, tenantId) => saml.validateSamlBundle(bundle, tenantId),
              importSamlBundle: (value, bundle) => saml.importSamlBundle(value, bundle),
              verifySamlBundle: (value, bundle) => saml.verifySamlBundle(value, bundle),
              importDirectorySecret: (value, connectorId, secret) =>
                directory.importDirectorySecret(value, connectorId, secret),
              verifyDirectorySecret: (value, connectorId, secret) =>
                directory.verifyDirectorySecret(value, connectorId, secret),
            },
            importAsset: (value, asset) => assets.importAsset(value, asset),
            verifyAsset: (value, asset) => assets.verifyAsset(value, asset),
            importPlugin: (value, plugin) => plugins.importPlugin(value, plugin),
            verifyPlugin: (value, plugin) => plugins.verifyPlugin(value, plugin),
            prepareLogicalTarget: (value, targetPlan) =>
              placement.prepareLogicalTarget(value, targetPlan),
            verifyLogicalTarget: (value, targetPlan) =>
              placement.verifyLogicalTarget(value, targetPlan),
            restorePhase8Envelope: async () => unavailable(),
            verifyPhase8Envelope: async () => false,
          }
        : {}) as Phase8InstalledAdapterPorts['otherStores'],
      rowTransform: {
        loadExternalPiiLogValues: (input, reference) =>
          piiLog.loadExternalPiiLogValues(input, reference),
      },
      keyManagerSnapshot: keyManager,
      recordSnapshots: {
        validateSamlBundle: saml.validateSamlBundle,
        validatePhase8Envelope,
        assertPluginSupported: (configuration) => plugins.assertPluginSupported(configuration),
        saml: saml.saml,
        directorySecrets: directory.directorySecrets,
        publicAssets: assets.publicAssets,
        userAvatars: assets.userAvatars,
        pluginConfiguration: plugins.pluginConfiguration,
        logicalPlacement: placement.logicalPlacement,
      },
      cleanup: {
        resolveSnapshotSource: (resourceId) =>
          resolveRecordedDatabase(env, currentContext(), resourceId),
        ...(discard
          ? { prepareImportCleanup: (cleanupContext) => discard.prepare(cleanupContext) }
          : {}),
        cleanupRestoreTarget: async (cleanupContext, target) =>
          discard ? discard.cleanupTarget(cleanupContext, target) : unavailable(),
        async cleanupAdditionalPage(cleanupContext) {
          if (discard) return discard.cleanupAdditional(cleanupContext);
          const inventoryDigest = await loadCancellationInventoryDigest(env, cleanupContext, now);
          const adapterContext = { context: cleanupContext } as never;
          await keyManager.release(
            adapterContext,
            await tenantBackupRecordSnapshotIdForInventory(
              cleanupContext.lease.tenantId,
              cleanupContext.lease.operationId,
              inventoryDigest,
              TENANT_BACKUP_KEY_MANAGER_RESOURCE_ID
            )
          );
          for (const record of records) {
            const snapshotId = await tenantBackupRecordSnapshotIdForInventory(
              cleanupContext.lease.tenantId,
              cleanupContext.lease.operationId,
              inventoryDigest,
              record.resourceId
            );
            // Staged R2 plan pages and bodies are deleted by prefix one page per call, so a
            // cancellation also removes pages written before their index was published.
            if (record.releasePage) {
              if (!(await record.releasePage(adapterContext, snapshotId))) return { done: false };
            } else await record.release(adapterContext, snapshotId);
          }
          return { done: true };
        },
        async assertClean(cleanupContext) {
          if (discard) return discard.assertClean(cleanupContext);
          const inventoryDigest = await loadCancellationInventoryDigest(env, cleanupContext, now);
          const adapterContext = { context: cleanupContext } as never;
          await keyManager.assertReleased(
            adapterContext,
            await tenantBackupRecordSnapshotIdForInventory(
              cleanupContext.lease.tenantId,
              cleanupContext.lease.operationId,
              inventoryDigest,
              TENANT_BACKUP_KEY_MANAGER_RESOURCE_ID
            )
          );
          for (const record of records)
            await record.assertReleased(
              adapterContext,
              await tenantBackupRecordSnapshotIdForInventory(
                cleanupContext.lease.tenantId,
                cleanupContext.lease.operationId,
                inventoryDigest,
                record.resourceId
              )
            );
        },
      },
      resolveAdminRestoreDatabase: async (restoreContext) =>
        restore?.databaseForRole(restoreContext, 'admin') ?? unavailable(),
      resolveCoreRestoreDatabase: async (restoreContext) =>
        restore?.databaseForRole(restoreContext, 'tenant_core/default') ?? unavailable(),
      resolveAdminR2RestoreDatabase: async (restoreContext) =>
        restore?.databaseForRole(restoreContext, 'admin') ?? unavailable(),
      resolveCoreR2RestoreDatabase: async (restoreContext) =>
        restore?.databaseForRole(restoreContext, 'tenant_core/default') ?? unavailable(),
      loadExternalPrerequisites: async () => (importing ? [] : unavailable()),
      loadDeliverySafety: async () =>
        importing
          ? {
              version: 1,
              sourceEnvironment: 'stopped',
              historicalDelivery: 'hold',
              scheduledCatchup: 'disabled',
              activation: 'new_events_only',
            }
          : unavailable(),
    },
  });
  return {
    ...installed,
    async runExclusiveImportActivation(activationContext, clock) {
      if (
        activationContext.operation.kind !== 'import' ||
        activationContext.operation.phase !== 'activate_restore' ||
        !guestAuthority
      )
        unavailable();
      if (
        activationContext.lease.tenantId !== context.lease.tenantId ||
        activationContext.lease.operationId !== context.lease.operationId ||
        activationContext.lease.owner !== context.lease.owner ||
        activationContext.lease.fencingToken !== context.lease.fencingToken
      )
        unavailable();
      activeContext = activationContext;
      if (await guestAuthority.enabled(activationContext))
        return runTenantBackupImportOperationStep(env, activationContext, installed.import, clock);
      // Non-users imports keep normal writer coverage; only the verified Guest coordinator
      // replaces it with an actual held tenant boundary.
      return runSamlDrCoveredOperation(env, undefined, async (covered) => {
        const fresh = await createProductionTenantBackupExportAdapter(
          covered,
          activationContext,
          clock
        );
        return runTenantBackupImportOperationStep(covered, activationContext, fresh.import, clock);
      });
    },
    ...(samlDr ? { export: withSamlDrSupplementExport(installed.export, samlDr) } : {}),
    bindContext(next) {
      if (
        next.operation.kind !== activeContext.operation.kind ||
        next.lease.operationId !== activeContext.lease.operationId ||
        next.lease.tenantId !== activeContext.lease.tenantId ||
        next.lease.owner !== activeContext.lease.owner ||
        next.lease.fencingToken !== activeContext.lease.fencingToken
      )
        throw new Error('backup_production_adapter_context_changed');
      activeContext = next;
    },
  };
}
