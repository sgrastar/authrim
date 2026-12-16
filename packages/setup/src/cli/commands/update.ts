import { cloudflareLoginCommand } from '../../core/cloudflare-login.js';
import {
  prepareLogArchiveReadinessAttempt,
  startLogArchiveReadiness,
  waitForLogArchiveReadiness,
} from '../../core/log-archive-readiness.js';
import { repairLogArchiveCatalogCredential } from '../../core/log-archive-catalog-credential.js';
/**
 * Update Command
 *
 * Updates workers for an existing environment without full init.
 * Compares local package versions with deployed versions and updates only changed workers.
 */

import chalk from 'chalk';
import { t } from '../../i18n/index.js';
import {
  emailSendingDomainMessage,
  ensureEmailSendingDomainForDeploy,
} from '../../core/email-sending-domain.js';
import {
  customDomainMessage,
  precheckWorkerCustomDomainsForDeploy,
} from '../../core/custom-domain-precheck.js';
import ora from '../timed-ora.js';
import { setPhaseTimingTarget, timePhase } from '../../core/phase-timings.js';
import { confirm } from '@inquirer/prompts';
import { resolve, join } from 'node:path';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';

import {
  acquireDeployConfigLock,
  acquireEnvironmentOperationLock,
  clearProvisionalWorkerScriptOwnership,
  loadLockFileAuto,
  reconcileD1ResourcesInLock,
  reconcileQueueResourcesInLock,
  reconcileSharedKVResourcesInLock,
  saveLockFile,
  type AuthrimLock,
  type DeployConfigLockProof,
  withR2SetupObjectKeys,
} from '../../core/lock.js';
import {
  deployAll,
  deployUiWorkerComponent,
  deployUiWorkerBindingTargets,
  UI_WORKER_COMPONENTS,
  resolveMissingUiWorkerBindingTargets,
  resolveExistingWorkerComponents,
  assertRequiredWorkerSecrets,
  lookupHmacDeployOptions,
  buildApiPackages,
  loadDeploySecretsFromKeys,
  type DeployOptions,
  type DeployResult,
  type DeploymentSummary,
  type UiWorkerComponent,
} from '../../core/deploy.js';
import {
  isWranglerInstalled,
  checkAuth,
  getWorkersSubdomain,
  findMigrationsRoot,
  ensureInitialTenantInD1,
  getRequiredQueues,
  getRequiredR2Buckets,
  listD1Databases,
  listKVNamespaces,
  listQueues,
  listR2Buckets,
  assertR2BucketOwnershipIdentity,
  assertR2BucketOwnershipForUse,
  readD1AppliedMigrationHistory,
} from '../../core/cloudflare.js';
import { runEphemeralSetupMachineAccess } from '../../core/setup-machine-access-lifecycle.js';
import { CORE_WORKER_COMPONENTS, getWorkerName, type WorkerComponent } from '../../core/naming.js';
import {
  prepareManagedWorkerScriptOwnership,
  type WorkerScriptOwnershipGuard,
} from '../../core/worker-script-ownership.js';
import {
  getLocalPackageVersions,
  getRootProductVersion,
  compareVersions,
  getComponentsToUpdate,
  getPackageVersion,
  type VersionComparison,
} from '../../core/version.js';
import {
  findAuthrimBaseDir,
  findKeysDirectory,
  getEnvironmentPaths,
  resolvePaths,
} from '../../core/paths.js';
import { saveMasterWranglerConfigs, syncWranglerConfigs } from '../../core/wrangler-sync.js';
import { buildWorkerDeploymentResourceIds } from '../../core/deployment-resource-ids.js';
import { ensureLockTokenFamilyIdPersisted } from '../../core/lock-token-family.js';
import { refreshWorkerDeploymentArtifacts } from '../../core/worker-deployment-artifacts.js';
import {
  createControlCoordinatorDeployer,
  isControlRecordedInLock,
  runControlRolloutHandoffSequence,
  shouldDeployControlBeforeRolloutHandoff,
} from '../../core/release-control-first.js';
import {
  compileControlWorkerInventoryFromArtifacts,
  registerControlWorkerInventory,
  registerUiWorkerInventoryFromArtifacts,
} from '../../core/control-worker-inventory.js';
import { refreshLockFromControlGeneratedState } from '../../core/control-generated-state.js';
import {
  discoverExternalCapabilities,
  registerExternalCapabilities,
} from '../../core/external-capability-registration.js';
import { publishDynamicPluginWorkerBundles } from '../../core/dynamic-plugin-publication.js';
import { publishLoginUiPresetsToEnvironment } from '../../core/login-ui-preset-publication.js';
import {
  publishAndActivateMigrationRelease,
  type MigrationReleaseArtifactPlan,
} from '../../core/migration-release-publication.js';
import { AuthrimConfigSchema } from '../../core/config.js';
import { ensureSupplementalKeyFiles } from '../../core/keys.js';
import {
  resolveAdminUiEntryUrl,
  resolveIssuerUrl,
  resolveLoginUiEntryUrl,
  resolveLoginUiExecutionOrigin,
} from '../../core/url-config.js';
import {
  calculateReleaseManifestChecksum,
  assertDatabaseOnlyWorkerCompatibility,
  assertReleaseDatabaseCompatibility,
  buildReleaseMigrationArtifactManifest,
  compareProductVersions,
  isProductVersion,
  listReleaseMigrationManifests,
  loadTargetReleaseMigrationManifest,
  readReleaseMigrationManifest,
  resolveReleaseMigrationExecutionManifest,
  resolveReleaseMigrationTargets,
  type ReleaseMigrationManifest,
} from '../../core/release-migrations.js';
import {
  assertControlSnapshotMatchesLock,
  recordControlMigratedEvidence,
  verifyDraftAppendDatabaseEvidence,
} from '../../core/release-draft-append-evidence.js';
import { resolveSameVersionDraftAppend } from '../../core/release-draft-append.js';
import { adoptControlGeneratedSchemaTargets } from '../../core/control-generated-schema-adoption.js';
import {
  applyReleaseSchemaUpdatePlan,
  buildReleaseSchemaUpdatePlan,
  getControlManagedReleaseStreamIds,
  type ReleaseSchemaUpdatePlan,
} from '../../core/release-update.js';
import {
  beginReleaseRolloutVerification,
  completeReleaseRolloutHandoff,
  createReleaseRolloutHandoff,
  getActiveReleaseRolloutHandoffStatus,
  getReleaseRolloutHandoffStatus,
  type ReleaseRolloutExpectedTarget,
  type ReleaseRolloutHandoffStatus,
  formatReleaseRolloutProgress,
  waitForReleaseRolloutAwaitingSetup,
} from '../../core/release-rollout-handoff.js';
import { executeReleaseRolloutTargetsAsSetup } from '../../core/release-rollout-setup-executor.js';
import {
  SetupR2ReleaseArtifactStore,
  createSetupOperatorD1Client,
} from '../../core/control-operator-executor.js';
import {
  buildWorkerHttpReadinessTargets,
  waitForWorkerDeploymentsReady,
  waitForWorkerHttpReady,
  waitForRouterWorkerReady,
} from '../../core/worker-readiness.js';
import { resolveUiDeploymentSettings, resolveUiPackageDir } from '../../core/ui-deployment.js';
import { mergeAndSaveUiEnv } from '../../core/ui-env.js';
import { ensureLoginUiClient } from '../../core/login-ui-client.js';
import { prepareAdminUiBffDeployment } from '../../core/admin-ui-bff-deployment.js';
import {
  withRecoveredReleaseUpdateState,
  withReleaseUpdateState,
  withSchemaTargetStates,
} from '../../core/release-state.js';
import {
  environmentOperationBlockMessage,
  evaluateEnvironmentOperation,
} from '../../core/environment-operation-policy.js';
import { publishInitialControlPlaneRuntimeSnapshot } from '../../core/control-plane-bootstrap.js';
import {
  checkpointReadyControlTokenGenerationForRedeploy,
  commitReadyControlTokenGenerationRedeploy,
} from '../../core/control-token-bootstrap-orchestrator.js';

export {
  withRecoveredReleaseUpdateState,
  withReleaseUpdateState,
  withSchemaTargetStates,
} from '../../core/release-state.js';

export async function recoverActiveControlReleaseRollout(input: {
  lock: AuthrimLock;
  environmentId: string;
  targetVersion: string;
  manifestChecksum: string;
  deferVerifiedInstalledRolloutCompletion?: boolean;
  loadActiveRollout?: (input: {
    controlDatabaseId: string;
    environmentId: string;
  }) => Promise<ReleaseRolloutHandoffStatus | null>;
}): Promise<{
  lock: AuthrimLock;
  activeRollout: ReleaseRolloutHandoffStatus | null;
  installedRolloutToFinalize: ReleaseRolloutHandoffStatus | null;
}> {
  const controlDatabase = input.lock.d1.CONTROL_DB;
  if (!controlDatabase) {
    return { lock: input.lock, activeRollout: null, installedRolloutToFinalize: null };
  }
  const activeRollout = await (input.loadActiveRollout ?? getActiveReleaseRolloutHandoffStatus)({
    controlDatabaseId: controlDatabase.id,
    environmentId: input.environmentId,
  });
  if (!activeRollout) {
    return { lock: input.lock, activeRollout: null, installedRolloutToFinalize: null };
  }
  if (
    activeRollout.targetVersion !== input.targetVersion &&
    input.deferVerifiedInstalledRolloutCompletion === true &&
    isVerifiedInstalledRolloutReadyForDeferredCompletion(input.lock, activeRollout)
  ) {
    return {
      lock: input.lock,
      activeRollout: null,
      installedRolloutToFinalize: activeRollout,
    };
  }
  return {
    lock: withRecoveredReleaseUpdateState(input.lock, {
      targetVersion: input.targetVersion,
      manifestChecksum: input.manifestChecksum,
      activeRollout,
    }),
    activeRollout,
    installedRolloutToFinalize: null,
  };
}

export function isVerifiedInstalledRolloutReadyForDeferredCompletion(
  lock: AuthrimLock,
  activeRollout: ReleaseRolloutHandoffStatus
): boolean {
  const installedVersion = lock.productVersion;
  const release = lock.releaseUpdate;
  const workers = Object.values(lock.workers ?? {});
  return Boolean(
    installedVersion &&
    activeRollout.targetVersion === installedVersion &&
    (activeRollout.sourceVersion === null ||
      activeRollout.sourceVersion === installedVersion ||
      activeRollout.sourceVersion === release?.previousProductVersion) &&
    (activeRollout.phase === 'awaiting_setup' || activeRollout.phase === 'verifying') &&
    activeRollout.completedTargets === activeRollout.totalTargets &&
    activeRollout.lastErrorCode === null &&
    release?.targetVersion === installedVersion &&
    release.phase === 'verified' &&
    workers.length > 0 &&
    workers.every(
      (worker) => worker.version === installedVersion && Boolean(worker.cloudflareVersionId)
    )
  );
}

export async function finalizeDeferredInstalledControlReleaseRollout(input: {
  controlDatabaseId: string;
  environmentId: string;
  rollout: ReleaseRolloutHandoffStatus | null;
  getStatus?: typeof getReleaseRolloutHandoffStatus;
  beginVerification?: typeof beginReleaseRolloutVerification;
  complete?: typeof completeReleaseRolloutHandoff;
}): Promise<void> {
  if (!input.rollout) return;
  const getStatus = input.getStatus ?? getReleaseRolloutHandoffStatus;
  const beginVerification = input.beginVerification ?? beginReleaseRolloutVerification;
  const complete = input.complete ?? completeReleaseRolloutHandoff;
  let current = await getStatus({
    controlDatabaseId: input.controlDatabaseId,
    environmentId: input.environmentId,
    operationId: input.rollout.operationId,
  });
  if (
    current.operationId !== input.rollout.operationId ||
    current.targetVersion !== input.rollout.targetVersion ||
    current.manifestDigest !== input.rollout.manifestDigest
  ) {
    throw new Error('release_rollout_deferred_identity_mismatch');
  }
  if (current.phase === 'completed') {
    if (current.completedTargets !== current.totalTargets || current.lastErrorCode !== null) {
      throw new Error('release_rollout_deferred_completed_state_inconsistent');
    }
    return;
  }
  if (
    current.completedTargets !== current.totalTargets ||
    current.lastErrorCode !== null ||
    (current.phase !== 'awaiting_setup' && current.phase !== 'verifying')
  ) {
    throw new Error(`release_rollout_deferred_completion_not_ready:${current.phase}`);
  }
  if (current.phase === 'awaiting_setup') {
    current = await beginVerification({
      controlDatabaseId: input.controlDatabaseId,
      environmentId: input.environmentId,
      operationId: input.rollout.operationId,
      actorId: 'setup:update',
    });
  }
  if (current.phase !== 'verifying') {
    throw new Error(`release_rollout_deferred_verification_conflict:${current.phase}`);
  }
  const completed = await complete({
    controlDatabaseId: input.controlDatabaseId,
    environmentId: input.environmentId,
    operationId: input.rollout.operationId,
    actorId: 'setup:update',
  });
  if (completed.phase !== 'completed') {
    throw new Error(`release_rollout_deferred_completion_conflict:${completed.phase}`);
  }
}

// =============================================================================
// Types
// =============================================================================

export interface UpdateCommandOptions {
  env?: string;
  all?: boolean;
  dryRun?: boolean;
  skipBuild?: boolean;
  allowDraftManifest?: boolean;
  databaseOnly?: boolean;
  externalSchemaReady?: boolean;
  yes?: boolean;
}

const CONTROL_COORDINATOR_SETTLE_MS = 65_000;
const RELEASE_ROLLOUT_OBSERVATION_MS = 30_000;

// =============================================================================
// Helpers
// =============================================================================

export function splitReleaseDeploymentForControlCoordinator(
  components: readonly WorkerComponent[]
): { coordinator: WorkerComponent[]; remaining: WorkerComponent[] } {
  if (!components.includes('ar-control')) {
    return { coordinator: [], remaining: [...components] };
  }
  return {
    coordinator: ['ar-control'],
    remaining: components.filter((component) => component !== 'ar-control'),
  };
}

export function includeRequiredReleaseControlCoordinator(
  components: readonly WorkerComponent[],
  controlManagedStreamIds: readonly string[],
  databaseOnly: boolean
): WorkerComponent[] {
  if (databaseOnly || controlManagedStreamIds.length === 0 || components.includes('ar-control')) {
    return [...components];
  }
  return [...components, 'ar-control'];
}

export function includeRequiredReleaseManagement(
  components: readonly WorkerComponent[],
  hasReleaseSchemaDelta: boolean,
  databaseOnly: boolean
): WorkerComponent[] {
  if (databaseOnly || !hasReleaseSchemaDelta || components.includes('ar-management')) {
    return [...components];
  }
  return [...components, 'ar-management'];
}

export function splitReleaseSchemaTargetsForControlHandoff(
  targets: ReleaseSchemaUpdatePlan['automaticTargets']
): {
  controlSchemaTargets: ReleaseSchemaUpdatePlan['automaticTargets'];
  remainingSetupTargets: ReleaseSchemaUpdatePlan['automaticTargets'];
} {
  const setupOwnedTargets = targets.filter((target) => target.target.scope !== 'tenant');
  return {
    controlSchemaTargets: setupOwnedTargets.filter(
      (target) => target.target.streamId === 'control-d1'
    ),
    remainingSetupTargets: setupOwnedTargets.filter(
      (target) => target.target.streamId !== 'control-d1'
    ),
  };
}

/** Setup applies the release targets of a Control that has no D1 token of its own. */
function setupReleaseTargetExecutor(input: {
  lock: AuthrimLock;
  env: string;
  controlDatabaseId: string;
  accountId?: string;
}) {
  return async (operationId: string, onTarget: (done: number, total: number) => void) => {
    const migrationReleaseBucket = input.lock.r2?.MIGRATION_RELEASES;
    if (!migrationReleaseBucket) throw new Error('migration_release_bucket_required');
    const verifyOwnership = () =>
      assertR2BucketOwnershipForUse({
        ...migrationReleaseBucket,
        environment: input.env,
        binding: 'MIGRATION_RELEASES',
      });
    await verifyOwnership();
    return executeReleaseRolloutTargetsAsSetup({
      client: await createSetupOperatorD1Client({ expectedAccountId: input.accountId }),
      controlDatabaseId: input.controlDatabaseId,
      environmentId: input.env,
      operationId,
      artifactStore: new SetupR2ReleaseArtifactStore(migrationReleaseBucket.name, verifyOwnership),
      onTarget,
    });
  };
}

async function awaitControlManagedReleaseRollout(input: {
  controlDatabaseId: string;
  environmentId: string;
  sourceVersion?: string;
  productVersion: string;
  manifestChecksum: string;
  manifest: ReleaseMigrationManifest;
  artifact: MigrationReleaseArtifactPlan;
  managedStreamIds: readonly string[];
  /** The verified target set of a same-version draft append; unset for every other rollout. */
  expectedTargets?: readonly ReleaseRolloutExpectedTarget[];
  lock: AuthrimLock;
  lockPath: string;
  /** Applies the targets setup takes over from a Control without a migration executor. */
  executeTargetsAsSetup?: (
    operationId: string,
    onTarget: (done: number, total: number) => void
  ) => Promise<{ claimed: number; nextAttemptAt: number | null }>;
}): Promise<{ lock: AuthrimLock; ready: boolean }> {
  const spinner = ora('Handing managed database migrations to Control...').start();
  try {
    const created = await createReleaseRolloutHandoff({
      controlDatabaseId: input.controlDatabaseId,
      environmentId: input.environmentId,
      sourceVersion: input.sourceVersion,
      targetVersion: input.productVersion,
      artifact: input.artifact,
      manifest: input.manifest,
      managedStreamIds: input.managedStreamIds,
      expectedTargets: input.expectedTargets,
      actorId: 'setup:update',
    });
    let workingLock = withReleaseUpdateState(input.lock, {
      targetVersion: input.productVersion,
      phase: 'control_handoff',
      manifestChecksum: input.manifestChecksum,
      controlOperationId: created.operationId,
      controlManifestDigest: input.artifact.manifestDigest,
      controlCompletedTargets: created.completedTargets,
      controlTotalTargets: created.totalTargets,
      controlManagedStreamIds: input.managedStreamIds,
    });
    await saveLockFile(workingLock, input.lockPath);
    const ready = await waitForReleaseRolloutAwaitingSetup({
      controlDatabaseId: input.controlDatabaseId,
      environmentId: input.environmentId,
      operationId: created.operationId,
      timeoutMs: RELEASE_ROLLOUT_OBSERVATION_MS,
      onProgress: (status, context) => {
        spinner.text = formatReleaseRolloutProgress(status, context);
      },
      executeTargetsAsSetup: input.executeTargetsAsSetup
        ? () =>
            input.executeTargetsAsSetup!(created.operationId, (done, total) => {
              spinner.text = `Control has no migration executor; setup is applying managed databases (${done}/${total})`;
            })
        : undefined,
    });
    if (
      ready.phase !== 'awaiting_setup' &&
      ready.phase !== 'verifying' &&
      ready.phase !== 'completed'
    ) {
      workingLock = withReleaseUpdateState(workingLock, {
        targetVersion: input.productVersion,
        phase: 'control_handoff',
        manifestChecksum: input.manifestChecksum,
        controlOperationId: ready.operationId,
        controlManifestDigest: input.artifact.manifestDigest,
        controlCompletedTargets: ready.completedTargets,
        controlTotalTargets: ready.totalTargets,
      });
      await saveLockFile(workingLock, input.lockPath);
      spinner.warn(
        `Control continues the database rollout in the background (${ready.completedTargets}/${ready.totalTargets})`
      );
      return { lock: workingLock, ready: false };
    }
    workingLock = withReleaseUpdateState(workingLock, {
      targetVersion: input.productVersion,
      phase: 'awaiting_setup',
      manifestChecksum: input.manifestChecksum,
      controlOperationId: ready.operationId,
      controlManifestDigest: input.artifact.manifestDigest,
      controlCompletedTargets: ready.completedTargets,
      controlTotalTargets: ready.totalTargets,
    });
    await saveLockFile(workingLock, input.lockPath);
    if (ready.phase !== 'completed') {
      await beginReleaseRolloutVerification({
        controlDatabaseId: input.controlDatabaseId,
        environmentId: input.environmentId,
        operationId: ready.operationId,
        actorId: 'setup:update',
      });
    }
    workingLock = withReleaseUpdateState(workingLock, {
      targetVersion: input.productVersion,
      phase: 'schema_applied',
      manifestChecksum: input.manifestChecksum,
      controlOperationId: ready.operationId,
      controlManifestDigest: input.artifact.manifestDigest,
      controlCompletedTargets: ready.completedTargets,
      controlTotalTargets: ready.totalTargets,
    });
    await saveLockFile(workingLock, input.lockPath);
    spinner.succeed(
      `Control-managed databases are ready (${ready.completedTargets}/${ready.totalTargets})`
    );
    return { lock: workingLock, ready: true };
  } catch (error) {
    spinner.fail('Control-managed database rollout did not become ready');
    throw error;
  }
}

async function completeControlManagedReleaseRollout(input: {
  controlDatabaseId: string;
  environmentId: string;
  operationId: string | undefined;
}): Promise<void> {
  if (!input.operationId) return;
  const current = await getReleaseRolloutHandoffStatus({
    controlDatabaseId: input.controlDatabaseId,
    environmentId: input.environmentId,
    operationId: input.operationId,
  });
  if (current.phase === 'completed') return;
  await completeReleaseRolloutHandoff({
    controlDatabaseId: input.controlDatabaseId,
    environmentId: input.environmentId,
    operationId: input.operationId,
    actorId: 'setup:update',
  });
}

function mergeDeploymentSummaries(
  first: DeploymentSummary,
  second: DeploymentSummary
): DeploymentSummary {
  return {
    totalComponents: first.totalComponents + second.totalComponents,
    successCount: first.successCount + second.successCount,
    failedCount: first.failedCount + second.failedCount,
    results: [...first.results, ...second.results],
    startedAt: first.startedAt,
    completedAt: second.completedAt,
    duration: first.duration + second.duration,
  };
}

function isWorkerDeploymentLeaseBusy(error: unknown): boolean {
  return error instanceof Error && error.message === 'worker_deployment_lease_busy';
}

async function waitForControlCoordinatorSettlement(): Promise<void> {
  await new Promise<void>((resolvePromise) => {
    setTimeout(resolvePromise, CONTROL_COORDINATOR_SETTLE_MS);
  });
}

/**
 * Display version comparison table
 */
/** Prints where each Worker custom domain of `components` stands. Read-only; never throws. */
async function printCustomDomainPrecheck(
  config: ReturnType<typeof AuthrimConfigSchema.parse>,
  components: readonly string[]
): Promise<void> {
  const checks = await timePhase('Checking custom domains', () =>
    precheckWorkerCustomDomainsForDeploy({ config, components, resume: false })
  );
  for (const check of checks) {
    const message = customDomainMessage(check);
    const line = t(message.key, message.params);
    console.log(
      message.level === 'ok'
        ? chalk.green(line)
        : message.level === 'blocking'
          ? chalk.red(line)
          : chalk.yellow(line)
    );
  }
}

function displayVersionTable(comparisons: VersionComparison[]): void {
  console.log(chalk.bold('\nVersion Comparison:'));
  console.log('─'.repeat(70));
  console.log(
    chalk.gray(`${'Worker'.padEnd(18)} ${'Deployed'.padEnd(14)} ${'Local'.padEnd(14)} Status`)
  );
  console.log('─'.repeat(70));

  for (const c of comparisons) {
    let status: string;
    if (c.needsUpdate) {
      if (!c.deployedVersion) {
        status = chalk.red('● not deployed');
      } else {
        status = chalk.yellow('⬆ update');
      }
    } else {
      status = chalk.green('✓ current');
    }

    // Pad with actual string lengths (accounting for chalk)
    const deployedPadded = c.deployedVersion
      ? c.deployedVersion.padEnd(14)
      : chalk.gray('-').padStart(1) + ' '.repeat(13);
    const localPadded = c.localVersion
      ? c.localVersion.padEnd(14)
      : chalk.gray('-').padStart(1) + ' '.repeat(13);

    console.log(`  ${c.component.padEnd(16)} ${deployedPadded} ${localPadded} ${status}`);
  }

  console.log('─'.repeat(70));
}

/**
 * Update lock file with deployment results AND version info
 */
export function updateLockWithDeploymentsAndVersions(
  lock: AuthrimLock,
  results: DeployResult[],
  localVersions: Partial<Record<WorkerComponent, string>>
): AuthrimLock {
  const workers = { ...lock.workers };
  const workerScriptOwnership = { ...lock.workerScriptOwnership };

  for (const result of results) {
    // A committed script followed by trigger/secret-cleanup failure is not a completed release
    // deployment. Retain the previous lock version so the next update must reconcile that Worker.
    if (!result.success) continue;
    if (!result.deployedAt || !result.cloudflareVersionId || !result.cloudflareScriptTag) {
      throw new Error(`worker_deployment_exact_version_unavailable:${result.component}`);
    }
    workers[result.component] = {
      name: result.workerName,
      deployedAt: result.deployedAt,
      version: localVersions[result.component] || result.version,
      cloudflareVersionId: result.cloudflareVersionId,
      cloudflareScriptTag: result.cloudflareScriptTag,
    };
    delete workerScriptOwnership[result.component];
  }

  return {
    ...lock,
    workers,
    workerScriptOwnership:
      Object.keys(workerScriptOwnership).length > 0 ? workerScriptOwnership : undefined,
    updatedAt: new Date().toISOString(),
  };
}

function displaySchemaUpdatePlan(plan: ReleaseSchemaUpdatePlan): void {
  console.log(chalk.bold('\nDatabase Schema Plan:'));
  console.log(`  Target release: ${chalk.cyan(plan.productVersion)}`);
  console.log(`  Automatic D1 targets: ${chalk.cyan(String(plan.automaticTargets.length))}`);
  const tenantTargets = plan.automaticTargets.filter((item) => item.target.scope === 'tenant');
  if (tenantTargets.length > 0) {
    const shardTargets = tenantTargets.filter((item) => item.target.shard !== undefined);
    console.log(
      `  Control-managed D1 targets: ${chalk.cyan(String(tenantTargets.length))}` +
        (shardTargets.length > 0 ? ` (${shardTargets.length} shard target(s))` : '')
    );
  }
  for (const blocked of plan.blockedTargets) {
    console.log(
      chalk.yellow(
        `  External target requires operator migration: ${blocked.target.connectionRef ?? blocked.target.id}`
      )
    );
    if (blocked.changedFiles.length > 0) {
      console.log(chalk.gray(`    ${blocked.changedFiles.join(', ')}`));
    }
  }
}

export function assertProductUpgradeAllowed(
  currentVersion: string | undefined,
  targetVersion: string
): void {
  if (currentVersion && compareProductVersions(targetVersion, currentVersion) < 0) {
    throw new Error(`product_downgrade_not_supported:${currentVersion}:${targetVersion}`);
  }
}

export function resolveLegacyDeploymentVersion(
  deployedVersions: Record<string, { version?: string }>
): {
  inferredVersion?: string;
  upgradeFloor?: string;
  ambiguous: boolean;
  invalidVersions?: string[];
} {
  const recordedVersions = [
    ...new Set(
      Object.values(deployedVersions).flatMap((deployment) =>
        deployment.version ? [deployment.version] : []
      )
    ),
  ];
  const invalidVersions = recordedVersions.filter((version) => !isProductVersion(version)).sort();
  const versions = recordedVersions.filter(isProductVersion).sort(compareProductVersions);
  return {
    ...(versions.length === 1 ? { inferredVersion: versions[0] } : {}),
    ...(versions.length > 0 ? { upgradeFloor: versions.at(-1) } : {}),
    ambiguous: versions.length > 1,
    ...(invalidVersions.length > 0 ? { invalidVersions } : {}),
  };
}

export function isUpdateSourceLockUnchanged(
  sourceLock: AuthrimLock,
  currentLock: AuthrimLock | null | undefined
): boolean {
  return Boolean(currentLock) && JSON.stringify(currentLock) === JSON.stringify(sourceLock);
}

export function resolveSchemaExecutionState(input: {
  plan: ReleaseSchemaUpdatePlan;
  resumableRelease?: NonNullable<AuthrimLock['releaseUpdate']>;
  acknowledgeExternal: boolean;
}): {
  acknowledgedManualTargets: Set<string>;
  remainingBlockedTargets: ReleaseSchemaUpdatePlan['blockedTargets'];
  automaticTargets: ReleaseSchemaUpdatePlan['automaticTargets'];
} {
  const acknowledgedManualTargets = new Set(input.resumableRelease?.manualTargets ?? []);
  if (input.acknowledgeExternal) {
    for (const target of input.plan.blockedTargets) {
      if (
        target.target.streamId &&
        !target.blockedReason?.startsWith('release_migration_stream_')
      ) {
        acknowledgedManualTargets.add(target.target.id);
      }
    }
  }
  const remainingBlockedTargets = input.plan.blockedTargets.filter(
    (target) =>
      !target.target.streamId ||
      target.blockedReason?.startsWith('release_migration_stream_') ||
      !acknowledgedManualTargets.has(target.target.id)
  );
  const completedTargets = new Set(
    input.resumableRelease && input.resumableRelease.phase !== 'planned'
      ? input.resumableRelease.appliedTargets
      : []
  );
  return {
    acknowledgedManualTargets,
    remainingBlockedTargets,
    automaticTargets: input.plan.automaticTargets.filter(
      (target) => !completedTargets.has(target.target.id)
    ),
  };
}

export function getUiComponentsToUpdate(input: {
  config: ReturnType<typeof AuthrimConfigSchema.parse>;
  lock: AuthrimLock;
  localVersions: ReadonlyMap<UiWorkerComponent, string>;
  all: boolean;
}): UiWorkerComponent[] {
  return UI_WORKER_COMPONENTS.filter((component) => {
    const enabled =
      component === 'ar-login-ui'
        ? input.config.components.loginUi !== false
        : input.config.components.adminUi !== false;
    if (!enabled || !input.localVersions.has(component)) return false;
    return (
      input.all ||
      input.lock.workers?.[component]?.version !== input.localVersions.get(component) ||
      !input.lock.workers?.[component]?.cloudflareVersionId
    );
  });
}

export function includeWorkersMissingExactVersionEvidence(
  components: readonly WorkerComponent[],
  lock: AuthrimLock
): WorkerComponent[] {
  const selected = new Set(components);
  for (const component of CORE_WORKER_COMPONENTS) {
    const worker = lock.workers?.[component];
    if (worker && !worker.cloudflareVersionId) selected.add(component);
  }
  return [...selected];
}

export function getWorkspaceVersionMismatches(input: {
  productVersion: string;
  apiVersions: Partial<Record<WorkerComponent, string>>;
  uiVersions: ReadonlyMap<UiWorkerComponent, string>;
}): string[] {
  return [
    ...CORE_WORKER_COMPONENTS.map(
      (component) => [component, input.apiVersions[component]] as const
    ),
    ...UI_WORKER_COMPONENTS.map(
      (component) => [component, input.uiVersions.get(component)] as const
    ),
  ]
    .filter(([, version]) => version !== input.productVersion)
    .map(([component, version]) => `${component}=${version ?? 'missing'}`);
}

export function assertUpdateCloudflareResourceIdentity(input: {
  lock: AuthrimLock;
  env: string;
  databases: Array<{ name: string; uuid: string }>;
  namespaces: Array<{ title: string; id: string }>;
  queues: Array<{ name: string; id?: string }>;
  requiredQueues: Array<{ binding: string; name: string }>;
  r2Buckets: Array<{ name: string }>;
  requiredR2BucketNames: readonly string[];
}): void {
  const d1 = reconcileD1ResourcesInLock(input.lock, input.env, input.databases);
  const kv = reconcileSharedKVResourcesInLock(d1.lock, input.env, input.namespaces);
  const queues = reconcileQueueResourcesInLock(kv.lock, input.queues, input.requiredQueues);
  const identityMismatches = [
    ...d1.identityMismatches.map((item) => ({ type: 'D1', ...item })),
    ...kv.identityMismatches.map((item) => ({ type: 'KV', ...item })),
    ...queues.identityMismatches.map((item) => ({ type: 'Queue', ...item })),
  ];
  if (identityMismatches.length > 0) {
    const summary = identityMismatches
      .map(
        (item) =>
          `${item.type}:${item.binding}:${item.lockedId ?? 'missing'}:${item.liveId ?? 'unavailable'}`
      )
      .join(',');
    throw new Error(`cloudflare_resource_identity_mismatch:${summary}`);
  }

  const missingResources = [
    ...d1.missingBindings.map((item) => `D1:${item.binding}:${item.name}`),
    ...kv.missingBindings.map((item) => `KV:${item.binding}:${item.name}`),
    ...queues.missingBindings.map((item) => `Queue:${item.binding}:${item.name}`),
  ];
  const liveR2BucketNames = new Set(input.r2Buckets.map((bucket) => bucket.name));
  for (const bucketName of input.requiredR2BucketNames) {
    if (!liveR2BucketNames.has(bucketName)) missingResources.push(`R2:${bucketName}`);
  }
  if (missingResources.length > 0) {
    throw new Error(`required_cloudflare_resources_missing:${missingResources.join(',')}`);
  }
}

async function deployReleaseUiWorkers(input: {
  env: string;
  baseDir: string;
  config: ReturnType<typeof AuthrimConfigSchema.parse>;
  lock: AuthrimLock;
  lockPath: string;
  components: UiWorkerComponent[];
  productVersion: string;
  release: ReleaseMigrationManifest;
  skipBuild: boolean;
  deployConfigLockProof: DeployConfigLockProof;
  workerScriptOwnership: WorkerScriptOwnershipGuard;
}): Promise<AuthrimLock> {
  if (input.components.length === 0) return input.lock;
  const coreDatabaseIdentifier = input.lock.d1.DB?.id;
  const adminDatabaseIdentifier = input.lock.d1.DB_ADMIN?.id;
  if (!coreDatabaseIdentifier || !adminDatabaseIdentifier) {
    throw new Error('fixed_bootstrap_databases_required_for_ui_update');
  }
  const keysDirectory = findKeysDirectory({
    env: input.env,
    sourceDir: input.baseDir,
    keysBaseDir: process.cwd(),
  });
  if (!keysDirectory) {
    throw new Error('UI Worker release update requires the environment keys directory.');
  }
  await ensureSupplementalKeyFiles(keysDirectory.path);
  const apiBaseUrl = resolveIssuerUrl(input.config, { env: input.env });
  const readiness = await waitForRouterWorkerReady({ apiBaseUrl });
  if (!readiness.ready) {
    throw new Error(
      `API router is not ready for UI deployment: ${readiness.error ?? readiness.checkedUrl}`
    );
  }

  const initialTenant = await ensureInitialTenantInD1(input.env, input.config, undefined, {
    databaseIdentifier: coreDatabaseIdentifier,
  });
  if (!initialTenant.success) {
    throw new Error(
      `Initial tenant prerequisite failed: ${initialTenant.error ?? 'unknown error'}`
    );
  }
  const snapshot = await publishInitialControlPlaneRuntimeSnapshot({
    env: input.env,
    config: input.config,
    lock: input.lock,
    rootDir: input.baseDir,
    keysDir: keysDirectory.path,
    release: input.release,
  });
  if (!snapshot.success) {
    throw new Error(`Initial tenant runtime snapshot failed: ${snapshot.error ?? 'unknown error'}`);
  }

  let workingLock = input.lock;
  for (const component of input.components) {
    // Each UI Worker is said and timed: they deploy in about a minute each, with no other output.
    const uiSpinner = ora(`Deploying ${component} (UI Worker)...`).start();
    try {
      let loginUiClientId: string | undefined;
      if (component === 'ar-login-ui') {
        loginUiClientId = await runEphemeralSetupMachineAccess({
          env: input.env,
          config: input.config,
          keysDir: keysDirectory.path,
          databaseIdentifier: adminDatabaseIdentifier,
          action: async () => {
            const client = await ensureLoginUiClient({
              apiBaseUrl,
              loginUiUrl: resolveLoginUiExecutionOrigin(input.config, { env: input.env }),
              keysDir: keysDirectory.path,
              tenantId: input.config.tenant.name,
            });
            if (!client.success || !client.clientId) {
              throw new Error(`Login UI client update failed: ${client.error ?? 'unknown error'}`);
            }
            return client.clientId;
          },
        });
      }

      const settings = resolveUiDeploymentSettings({
        component,
        config: input.config,
        apiBaseUrl,
        loginUiClientId,
      });
      if (component === 'ar-login-ui' && loginUiClientId) {
        await mergeAndSaveUiEnv(
          getEnvironmentPaths({ baseDir: input.baseDir, env: input.env }).uiEnv,
          settings.uiEnv
        );
      }
      const adminUiBffSecrets =
        component === 'ar-admin-ui'
          ? await prepareAdminUiBffDeployment({
              env: input.env,
              config: input.config,
              keysDir: keysDirectory.path,
              databaseIdentifier: adminDatabaseIdentifier,
            })
          : undefined;
      const result = await deployUiWorkerComponent(component, {
        env: input.env,
        rootDir: input.baseDir,
        apiBaseUrl: settings.apiBaseUrl,
        runtimeApiBackendUrl: settings.runtimeApiBackendUrl,
        uiEnvConfig: settings.uiEnv,
        serviceBindingName: settings.serviceBindingName,
        workersDev: settings.workersDev,
        routes: settings.routes,
        sourcePackage: settings.sourcePackage,
        adminUiBffSecrets,
        skipBuild: input.skipBuild,
        deployConfigLockProof: input.deployConfigLockProof,
        workerScriptOwnership: input.workerScriptOwnership,
        // The spinner above times the whole UI Worker step, preparation and checks included.
        timePhase: false,
      });
      if (
        !result.success ||
        !result.deployedAt ||
        !result.cloudflareVersionId ||
        !result.cloudflareScriptTag
      ) {
        throw new Error(
          `${component} release deployment failed: ${result.error ?? 'unknown error'}`
        );
      }
      const visibility = await waitForWorkerDeploymentsReady({
        targets: [
          {
            workerName: result.projectName,
            deployedAt: result.deployedAt,
            expectedVersionId: result.cloudflareVersionId,
          },
        ],
      });
      if (!visibility.ready) {
        throw new Error(
          `${component} release deployment did not become visible: ${visibility.error ?? 'unknown verification error'}`
        );
      }
      const workersSubdomain = await getWorkersSubdomain();
      const entryUrl =
        component === 'ar-login-ui'
          ? resolveLoginUiEntryUrl(input.config, { env: input.env, workersSubdomain })
          : resolveAdminUiEntryUrl(input.config, { env: input.env, workersSubdomain });
      const httpReadiness = await waitForWorkerHttpReady({
        targets: [{ workerName: result.projectName, url: entryUrl, allowRedirectResponse: true }],
      });
      if (!httpReadiness.ready) {
        throw new Error(
          `${component} release deployment is not reachable: ${httpReadiness.error ?? entryUrl}`
        );
      }
      workingLock = clearProvisionalWorkerScriptOwnership(
        {
          ...workingLock,
          workers: {
            ...workingLock.workers,
            [component]: {
              name: result.projectName,
              deployedAt: result.deployedAt,
              version: input.productVersion,
              cloudflareVersionId: result.cloudflareVersionId,
              cloudflareScriptTag: result.cloudflareScriptTag,
            },
          },
          updatedAt: new Date().toISOString(),
        },
        [component]
      );
      await saveLockFile(workingLock, input.lockPath);
      uiSpinner.succeed(`${component} deployed`);
    } catch (error) {
      uiSpinner.fail(`${component} deployment failed`);
      throw error;
    }
  }
  const controlDatabaseId = workingLock.d1.CONTROL_DB?.id;
  if (!controlDatabaseId) {
    throw new Error('control_database_required_for_ui_worker_inventory');
  }
  await registerUiWorkerInventoryFromArtifacts({
    baseDir: input.baseDir,
    environmentId: input.env,
    environmentName: input.env,
    controlDatabaseName: controlDatabaseId,
    components: input.components,
    environmentBootstrap: {
      defaultResidencyPolicyId: input.config.profiles.defaults.residency,
      automaticProvisioning: input.config.controlPlane?.automaticProvisioning === true,
    },
    registeredBy: 'setup:update-ui',
    adminUiVariant: input.config.components?.adminUiVariant,
    disableMissing: false,
  });
  return workingLock;
}

// =============================================================================
// Update Command
// =============================================================================

export async function updateCommand(options: UpdateCommandOptions): Promise<void> {
  console.log(chalk.bold('\n🔄 Authrim Worker Update\n'));

  const baseDir = findAuthrimBaseDir(process.cwd());
  const env = options.env;

  // Validate required options
  if (!env) {
    console.error(chalk.red('Error: --env is required'));
    console.log(chalk.yellow('\nUsage:'));
    console.log('  authrim-setup update --env <name>');
    console.log('  authrim-setup update --env prod --all      # Update all workers');
    console.log('  authrim-setup update --env prod --dry-run  # Preview changes');
    process.exit(1);
  }
  setPhaseTimingTarget({ env, baseDir });

  // Check prerequisites
  const spinner = ora('Checking prerequisites...').start();

  if (!(await isWranglerInstalled())) {
    spinner.fail('Wrangler is not installed');
    console.log(chalk.yellow('\nInstall wrangler:'));
    console.log('  npm install -g wrangler');
    process.exit(1);
  }

  const auth = await checkAuth();
  if (!auth.isLoggedIn) {
    spinner.fail('Not logged in to Cloudflare');
    console.log(chalk.yellow('\nLogin with:'));
    console.log(`  ${cloudflareLoginCommand()}`);
    process.exit(1);
  }

  spinner.succeed(`Logged in as ${auth.email || 'unknown'}`);

  // Load lock file
  spinner.start('Loading environment...');

  const { lock, path: lockPath } = await loadLockFileAuto(baseDir, env);

  if (!lock) {
    spinner.fail('Lock file not found');
    console.log(chalk.yellow(`\nEnvironment "${env}" not found.`));
    console.log(chalk.yellow('Run "authrim-setup init" first to create the environment.'));
    process.exit(1);
  }
  if (lock.env !== env) {
    throw new Error('update_lock_environment_mismatch');
  }

  spinner.succeed(`Environment loaded: ${env}`);
  console.log(chalk.gray(`  Lock file: ${lockPath}`));
  let workingLock = lock;
  const resolvedEnvironment = resolvePaths({ baseDir, env });
  if (resolvedEnvironment.type === 'legacy') {
    console.error(
      chalk.red('This environment still uses the legacy local file layout and cannot be updated.')
    );
    console.log(
      chalk.yellow(`Run authrim-setup migrate --env ${env}, then rerun authrim-setup update.`)
    );
    process.exit(1);
  }
  const envPaths = getEnvironmentPaths({ baseDir, env });
  if (!existsSync(envPaths.config)) {
    console.error(chalk.red(`Configuration file not found: ${envPaths.config}`));
    process.exit(1);
  }
  const config = AuthrimConfigSchema.parse(JSON.parse(await readFile(envPaths.config, 'utf-8')));
  if (config.environment.prefix !== env) {
    throw new Error('update_config_environment_mismatch');
  }

  // Get version comparison
  spinner.start('Comparing versions...');

  const localVersions = await getLocalPackageVersions(baseDir);
  const productVersion = await getRootProductVersion(baseDir);
  const operationDecision = evaluateEnvironmentOperation({
    operation: 'release_update',
    lock,
    targetVersion: productVersion,
  });
  if (!operationDecision.allowed) {
    spinner.fail('The environment cannot enter a release update');
    console.error(chalk.red(environmentOperationBlockMessage(operationDecision, productVersion)));
    process.exit(1);
  }
  const localUiVersions = new Map<UiWorkerComponent, string>();
  for (const component of UI_WORKER_COMPONENTS) {
    const version = await getPackageVersion(
      resolveUiPackageDir(baseDir, component, config.components?.adminUiVariant)
    );
    if (version) localUiVersions.set(component, version);
  }
  const mismatchedPackages = getWorkspaceVersionMismatches({
    productVersion,
    apiVersions: localVersions,
    uiVersions: localUiVersions,
  });
  if (mismatchedPackages.length > 0) {
    spinner.fail('Package versions do not match the Authrim product version');
    console.error(
      chalk.red(`Expected ${productVersion}; mismatched: ${mismatchedPackages.join(', ')}`)
    );
    process.exit(1);
  }

  // Build deployed versions from lock file
  const deployedVersions: Record<string, { version?: string; deployedAt?: string }> = {};
  if (lock.workers) {
    for (const [component, info] of Object.entries(lock.workers)) {
      deployedVersions[component] = {
        version: info.version,
        deployedAt: info.deployedAt,
      };
    }
  }
  const legacyDeploymentVersion = resolveLegacyDeploymentVersion(deployedVersions);
  if (legacyDeploymentVersion.invalidVersions?.length) {
    spinner.fail('Deployed Worker versions contain invalid product versions');
    console.error(chalk.red(legacyDeploymentVersion.invalidVersions.join(', ')));
    process.exit(1);
  }
  if (!workingLock.productVersion) {
    if (legacyDeploymentVersion.inferredVersion) {
      workingLock = { ...workingLock, productVersion: legacyDeploymentVersion.inferredVersion };
    } else if (legacyDeploymentVersion.ambiguous) {
      console.log(
        chalk.yellow(
          '  Legacy Worker versions are mixed; database schemas will be reconciled from cumulative migration history.'
        )
      );
    }
  }

  const comparisons = compareVersions(localVersions, deployedVersions);

  spinner.succeed('Version comparison complete');

  // Display version table
  displayVersionTable(comparisons);

  // Get components to update
  const componentsToUpdate = includeWorkersMissingExactVersionEvidence(
    getComponentsToUpdate(comparisons, options.all || false),
    workingLock
  );
  const uiComponentsToUpdate = getUiComponentsToUpdate({
    config,
    lock: workingLock,
    localVersions: localUiVersions,
    all: options.all === true,
  });
  let updateCount = componentsToUpdate.length + uiComponentsToUpdate.length;
  console.log(
    chalk.cyan(
      `\n${updateCount} worker(s) ${options.all ? 'to deploy' : 'need updating'} ` +
        `(${componentsToUpdate.length} API, ${uiComponentsToUpdate.length} UI)`
    )
  );

  spinner.start('Resolving release migration manifest...');
  const migrationSearch = await findMigrationsRoot(baseDir, undefined, { strictRoot: true });
  if (!migrationSearch.path) {
    spinner.fail('Migration directory not found');
    console.error(chalk.red(migrationSearch.searchPaths.join(', ')));
    process.exit(1);
  }
  const migrationsRoot = migrationSearch.path;
  let targetManifestResult: ReturnType<typeof loadTargetReleaseMigrationManifest>;
  try {
    targetManifestResult = loadTargetReleaseMigrationManifest({
      migrationsRoot,
      productVersion,
      allowDraft: options.allowDraftManifest === true,
    });
  } catch (error) {
    spinner.fail('Release migration manifest could not be loaded');
    console.error(chalk.red(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
  if (targetManifestResult.draft) {
    console.log(chalk.yellow('  Using a development draft migration manifest.'));
  }
  try {
    assertProductUpgradeAllowed(
      workingLock.productVersion ?? legacyDeploymentVersion.upgradeFloor,
      productVersion
    );
  } catch {
    spinner.fail('Authrim product downgrades are not supported');
    console.error(
      chalk.red(
        `Current ${workingLock.productVersion ?? legacyDeploymentVersion.upgradeFloor ?? 'unknown'}; requested ${productVersion}`
      )
    );
    process.exit(1);
  }
  const manifestChecksum = calculateReleaseManifestChecksum(targetManifestResult.manifest);
  const physicalTargets = resolveReleaseMigrationTargets({ lock: workingLock, config });
  // Databases Control created after the last schema plan reach the lock without schema evidence.
  // Adopt their own recorded history (in memory only; the lock is saved later in the normal flow).
  const controlGeneratedAdoption = await adoptControlGeneratedSchemaTargets({
    lock: workingLock,
    targets: physicalTargets,
    manifest: targetManifestResult.manifest,
    manifestChecksum,
    readHistory: readD1AppliedMigrationHistory,
  });
  if (controlGeneratedAdoption.adopted.length > 0) {
    workingLock = controlGeneratedAdoption.lock;
    console.log(
      chalk.gray(
        `  Recorded migration evidence from ${controlGeneratedAdoption.adopted.length} Control-created database(s): ${controlGeneratedAdoption.adopted.map((entry) => `${entry.binding} (${entry.fileCount} files)`).join(', ')}`
      )
    );
  }
  try {
    assertReleaseDatabaseCompatibility({
      manifest: targetManifestResult.manifest,
      manifestChecksum,
      installedProductVersion: workingLock.productVersion,
      installedSchemaManifestChecksums: Object.values(workingLock.schemaTargets ?? {}).map(
        (state) => state.manifestChecksum
      ),
      installedSchemaTargets: workingLock.schemaTargets,
      currentTargets: physicalTargets,
      targetManifestIsDraft: targetManifestResult.draft,
    });
  } catch (error) {
    spinner.fail('This pre-1.0 database baseline requires a fresh installation');
    console.error(chalk.red(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
  const minimumProductVersion = targetManifestResult.manifest.minimumProductVersion;
  if (
    minimumProductVersion &&
    (!workingLock.productVersion ||
      compareProductVersions(workingLock.productVersion, minimumProductVersion) < 0)
  ) {
    spinner.fail('The deployed Authrim release is below this manifest upgrade boundary');
    console.error(
      chalk.red(
        `Current ${workingLock.productVersion ?? 'unknown'}; minimum supported ${minimumProductVersion}`
      )
    );
    process.exit(1);
  }
  let currentManifest: ReturnType<typeof readReleaseMigrationManifest> | undefined;
  if (workingLock.productVersion) {
    const currentManifestPath = join(
      migrationsRoot,
      'releases',
      `${workingLock.productVersion}.json`
    );
    if (existsSync(currentManifestPath)) {
      currentManifest = readReleaseMigrationManifest(currentManifestPath);
    }
  }
  let sameVersionDraftAppend: ReturnType<typeof resolveSameVersionDraftAppend>;
  try {
    sameVersionDraftAppend = resolveSameVersionDraftAppend({
      migrationsRoot,
      manifest: targetManifestResult.manifest,
      manifestChecksum,
      manifestIsDraft: targetManifestResult.draft,
      lock: workingLock,
      targets: physicalTargets,
      // A dry run may ask the remote questions but must not fetch from it.
      allowFetch: options.dryRun !== true,
    });
  } catch (error) {
    spinner.fail('The development draft cannot be appended to the installed release');
    console.error(chalk.red(error instanceof Error ? error.message : String(error)));
    process.exit(1);
  }
  if (sameVersionDraftAppend) {
    console.log(
      chalk.yellow(
        `  Appending ${sameVersionDraftAppend.appendedFileCount} unapplied migration(s) of the draft ` +
          `to the installed ${productVersion} release (recorded files verified as an exact prefix).`
      )
    );
  }
  if (sameVersionDraftAppend) {
    // The lock is only evidence about the databases; read each one back before anything changes.
    // This runs even when nothing is left to append (a resume after the databases finished), since
    // a database restored in between must not be accepted on the strength of the lock alone.
    try {
      await verifyDraftAppendDatabaseEvidence({
        append: sameVersionDraftAppend,
        targets: physicalTargets,
        onProgress: (message) => {
          spinner.text = message;
        },
      });
    } catch (error) {
      spinner.fail('The recorded migration history does not match the lock');
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exit(1);
    }
  }
  if (sameVersionDraftAppend) {
    // A release candidate file of the same version describes the draft, not what the databases
    // already hold; the per-target lock evidence is the only record of what is applied.
    currentManifest = undefined;
  }
  const availableReleaseManifests = listReleaseMigrationManifests(migrationsRoot).map(
    (release) => release.manifest
  );
  const migrationExecutionManifest = resolveReleaseMigrationExecutionManifest({
    targetManifest: targetManifestResult.manifest,
    installedProductVersion: workingLock.productVersion,
    availableManifests: availableReleaseManifests,
    sameVersionDraftAppend,
  });
  // A retry of an unfinished same-version append keeps the streams it first handed to Control, so
  // the artifact (and therefore the Control operation) is rebuilt identically.
  const priorRelease = workingLock.releaseUpdate;
  const priorControlManagedStreamIds =
    sameVersionDraftAppend &&
    priorRelease?.targetVersion === productVersion &&
    priorRelease.manifestChecksum === manifestChecksum &&
    priorRelease.phase !== 'verified'
      ? (priorRelease.controlManagedStreamIds ?? [])
      : [];
  // The Control artifact is only needed when the plan carries migrations or an unfinished handoff
  // must be resumed. Building it for a no-op same-version update would need a self-referential
  // upgrade path.
  const needsMigrationArtifact =
    migrationExecutionManifest.streams.some((stream) => stream.files.length > 0) ||
    priorControlManagedStreamIds.length > 0;
  const migrationArtifactManifest =
    workingLock.productVersion && needsMigrationArtifact
      ? buildReleaseMigrationArtifactManifest({
          targetManifest: targetManifestResult.manifest,
          installedProductVersion: workingLock.productVersion,
          availableManifests: availableReleaseManifests,
          sameVersionDraftAppend,
        })
      : targetManifestResult.manifest;
  const targetManifestCache = new Map<string, ReturnType<typeof readReleaseMigrationManifest>>();
  const currentManifestForTarget = (
    target: (typeof physicalTargets)[number]
  ): ReturnType<typeof readReleaseMigrationManifest> | undefined => {
    const state = workingLock.schemaTargets?.[target.id];
    if (!state) return undefined;
    if (state.streamId === target.streamId && state.files) {
      const targetStream = migrationExecutionManifest.streams.find(
        (stream) => stream.id === target.streamId
      );
      if (!targetStream) return undefined;
      return {
        formatVersion: 2,
        productVersion: state.productVersion,
        streams: [
          {
            id: targetStream.id,
            schemaFamily: targetStream.schemaFamily,
            dialect: targetStream.dialect,
            targetKind: targetStream.targetKind,
            logicalRoles: targetStream.logicalRoles,
            files: state.files,
          },
        ],
      };
    }
    if (state.productVersion === productVersion) {
      return state.manifestChecksum === manifestChecksum ? migrationExecutionManifest : undefined;
    }
    const cached = targetManifestCache.get(state.productVersion);
    if (cached) return cached;
    const path = join(migrationsRoot, 'releases', `${state.productVersion}.json`);
    if (!existsSync(path)) return undefined;
    const manifest = readReleaseMigrationManifest(path);
    if (manifest.productVersion !== state.productVersion) return undefined;
    if (calculateReleaseManifestChecksum(manifest) !== state.manifestChecksum) return undefined;
    targetManifestCache.set(state.productVersion, manifest);
    return manifest;
  };
  const schemaPlan = buildReleaseSchemaUpdatePlan({
    targetManifest: migrationExecutionManifest,
    currentManifest,
    currentManifestForTarget,
    requireCurrentManifestForTargets: true,
    targets: physicalTargets,
  });
  spinner.succeed('Release migration plan resolved');
  displaySchemaUpdatePlan(schemaPlan);
  const hasReleaseSchemaDelta = migrationExecutionManifest.streams.some(
    (stream) => stream.files.length > 0
  );
  if (options.databaseOnly) {
    if (options.all) {
      spinner.fail('--database-only cannot be combined with --all');
      process.exit(1);
    }
    if (!hasReleaseSchemaDelta) {
      spinner.fail('The target release has no database schema changes');
      process.exit(1);
    }
    try {
      assertDatabaseOnlyWorkerCompatibility(
        targetManifestResult.manifest,
        workingLock.productVersion
      );
    } catch (error) {
      spinner.fail('The current Workers are not compatible with the target database schema');
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exit(1);
    }
    const inconsistentWorkers = Object.entries(workingLock.workers ?? {}).filter(
      ([, worker]) => worker.version !== workingLock.productVersion || !worker.cloudflareVersionId
    );
    if (inconsistentWorkers.length > 0 || Object.keys(workingLock.workers ?? {}).length === 0) {
      spinner.fail('Exact current Worker version evidence is required for a database-only update');
      console.error(
        chalk.red(
          `Expected ${workingLock.productVersion ?? 'unknown'}; mismatched: ${
            inconsistentWorkers.map(([component]) => component).join(', ') ||
            'no deployed Workers recorded'
          }`
        )
      );
      process.exit(1);
    }
    componentsToUpdate.splice(0, componentsToUpdate.length);
    uiComponentsToUpdate.splice(0, uiComponentsToUpdate.length);
    updateCount = 0;
    console.log(
      chalk.yellow(
        `  Database-only mode: retaining Workers at ${workingLock.productVersion}; productVersion will not advance.`
      )
    );
  }
  const controlManagedStreamIds =
    priorControlManagedStreamIds.length > 0
      ? [...priorControlManagedStreamIds]
      : getControlManagedReleaseStreamIds({
          targetManifest: migrationExecutionManifest,
          currentManifest,
        });
  const componentsWithCoordinator = includeRequiredReleaseControlCoordinator(
    componentsToUpdate,
    controlManagedStreamIds,
    options.databaseOnly === true
  );
  if (componentsWithCoordinator.length !== componentsToUpdate.length) {
    componentsToUpdate.push('ar-control');
    updateCount += 1;
    console.log(
      chalk.gray('  ar-control will be redeployed first to coordinate managed database migrations.')
    );
  }
  if (controlManagedStreamIds.length > 0) {
    console.log(
      chalk.gray(
        `  Control will snapshot and migrate managed databases for: ${controlManagedStreamIds.join(', ')}`
      )
    );
  }
  const componentsWithManagement = includeRequiredReleaseManagement(
    componentsToUpdate,
    hasReleaseSchemaDelta,
    options.databaseOnly === true
  );
  if (componentsWithManagement.length !== componentsToUpdate.length) {
    componentsToUpdate.push('ar-management');
    updateCount += 1;
    console.log(
      chalk.gray('  ar-management will be redeployed to publish refreshed schema registrations.')
    );
  }

  const recoveredRollout = await recoverActiveControlReleaseRollout({
    lock: workingLock,
    environmentId: env,
    targetVersion: productVersion,
    manifestChecksum,
    deferVerifiedInstalledRolloutCompletion: controlManagedStreamIds.length === 0,
  });
  workingLock = recoveredRollout.lock;
  if (recoveredRollout.activeRollout) {
    console.log(
      chalk.yellow(
        `  Recovered active Control release rollout ${recoveredRollout.activeRollout.operationId} (${recoveredRollout.activeRollout.phase}).`
      )
    );
  }
  if (recoveredRollout.installedRolloutToFinalize) {
    console.log(
      chalk.yellow(
        `  Preserving verified ${recoveredRollout.installedRolloutToFinalize.targetVersion} Control rollout ${recoveredRollout.installedRolloutToFinalize.operationId} until the new Worker release is verified.`
      )
    );
  }

  const resumableRelease =
    workingLock.releaseUpdate?.targetVersion === productVersion &&
    workingLock.releaseUpdate.manifestChecksum === manifestChecksum
      ? workingLock.releaseUpdate
      : undefined;
  const schemaExecutionState = resolveSchemaExecutionState({
    plan: schemaPlan,
    resumableRelease,
    acknowledgeExternal: options.externalSchemaReady === true,
  });
  const { acknowledgedManualTargets, remainingBlockedTargets } = schemaExecutionState;
  if (remainingBlockedTargets.length > 0 && !options.dryRun) {
    const hardBlocked = remainingBlockedTargets.filter((target) => !target.target.streamId);
    console.error(
      chalk.red(
        hardBlocked.length > 0
          ? `\nNo release migration stream exists for: ${hardBlocked.map((target) => target.target.id).join(', ')}`
          : '\nExternal database migrations are required. Apply the listed release stream with operator-managed database tooling, then rerun with --external-schema-ready.'
      )
    );
    process.exit(1);
  }

  if (sameVersionDraftAppend && controlManagedStreamIds.length > 0) {
    // Control applies SQL to every database it snapshots; compare its set with the lock's first.
    const controlDatabaseId = workingLock.d1.CONTROL_DB?.id;
    try {
      if (!controlDatabaseId) throw new Error('control_database_required_for_release_rollout');
      await assertControlSnapshotMatchesLock({
        controlDatabaseId,
        environmentId: env,
        targets: physicalTargets,
        managedStreamIds: controlManagedStreamIds,
      });
    } catch (error) {
      spinner.fail('Control would migrate a different set of databases than the lock records');
      console.error(chalk.red(error instanceof Error ? error.message : String(error)));
      process.exit(1);
    }
  }

  // A resumed update whose handoff row already exists keeps the earlier order (see helper docs).
  const deployControlFirst = shouldDeployControlBeforeRolloutHandoff({
    componentsToUpdate,
    controlManagedStreamIds,
    handoffAlreadyCreated: Boolean(resumableRelease?.controlOperationId),
    controlAlreadyDeployed: isControlRecordedInLock(workingLock),
  });

  // Confirm update
  if (!options.yes) {
    const confirmed = await confirm({
      message: options.dryRun
        ? 'Show the complete release update plan?'
        : options.databaseOnly
          ? `Update database schemas to ${productVersion} and retain Workers at ${workingLock.productVersion}?`
          : `Update schema targets and ${updateCount} worker(s) to ${productVersion}?`,
      default: true,
    });

    if (!confirmed) {
      console.log(chalk.yellow('\nUpdate cancelled.'));
      return;
    }
  }

  // Dry run mode
  if (options.dryRun) {
    console.log(chalk.bold('\n[DRY RUN] Would update:'));
    for (const component of componentsToUpdate) {
      const c = comparisons.find((x) => x.component === component);
      if (c) {
        const from = c.deployedVersion || 'new';
        console.log(`  • ${component}: ${from} → ${c.localVersion}`);
      }
    }
    for (const component of uiComponentsToUpdate) {
      console.log(
        `  • ${component}: ${workingLock.workers?.[component]?.version ?? 'new'} → ${productVersion}`
      );
    }
    for (const target of schemaPlan.automaticTargets) {
      console.log(
        `  • schema ${target.target.binding ?? target.target.id}: ${target.target.streamId}`
      );
    }
    if (deployControlFirst) {
      console.log(
        chalk.gray(
          '\n  Order: Control schema → deploy ar-control → publish migration release → hand off managed databases to Control → remaining schemas → other Workers.'
        )
      );
    }
    // The custom-domain check only reads, so a dry run shows it too.
    if (options.databaseOnly !== true) {
      console.log('');
      await printCustomDomainPrecheck(config, [...componentsToUpdate, ...uiComponentsToUpdate]);
    }
    console.log(chalk.gray('\nNo changes made.'));
    return;
  }

  const operationLock = await acquireEnvironmentOperationLock(lockPath, 'update');
  let deployConfigLock: Awaited<ReturnType<typeof acquireDeployConfigLock>> | undefined;
  try {
    deployConfigLock = await acquireDeployConfigLock({
      baseDir,
      env,
      operation: 'update',
    });
    const lockedEnvironment = await loadLockFileAuto(baseDir, env);
    if (!isUpdateSourceLockUnchanged(lock, lockedEnvironment.lock)) {
      throw new Error('environment_changed_while_waiting_for_update_lock');
    }
    const lockedConfig = AuthrimConfigSchema.parse(
      JSON.parse(await readFile(envPaths.config, 'utf-8'))
    );
    if (lockedConfig.environment.prefix !== env) {
      throw new Error('update_config_environment_mismatch_after_operation_lock');
    }
    if (JSON.stringify(lockedConfig) !== JSON.stringify(config)) {
      throw new Error('config_changed_while_waiting_for_update_lock');
    }
    const lockedTargetManifest = loadTargetReleaseMigrationManifest({
      migrationsRoot,
      productVersion,
      allowDraft: options.allowDraftManifest === true,
    });
    if (
      lockedTargetManifest.draft !== targetManifestResult.draft ||
      calculateReleaseManifestChecksum(lockedTargetManifest.manifest) !== manifestChecksum
    ) {
      throw new Error('release_manifest_changed_while_waiting_for_update_lock');
    }

    // The log archive check waits for the Pipeline to commit the probe row (up to ~5 min). It is
    // started before the UI Workers deploy and waited for after them, so the two overlap.
    let startedLogArchiveCheck: {
      attempt: ReturnType<typeof prepareLogArchiveReadinessAttempt>;
      sentAt: number;
      proof: Awaited<ReturnType<typeof startLogArchiveReadiness>>;
    } | null = null;
    const logArchiveReadinessInput = async () => {
      const archive = lockedConfig.logging?.archive,
        signing = workingLock.controlKeyState?.smokeRpc;
      let owned = workingLock.logArchive;
      const keys = findKeysDirectory({ env, sourceDir: baseDir, keysBaseDir: process.cwd() });
      if (!archive || !owned || !signing || !keys)
        throw new Error('log_archive_readiness_identity_required');
      // Archives set up before the Catalog maintenance credential existed get it here, before
      // readiness (which refuses a lock without it) is attempted.
      owned = await repairLogArchiveCatalogCredential({
        baseDir,
        environment: env,
        keysDir: keys.path,
        owned,
        onProgress: (message: string) => console.log(chalk.gray(message)),
      });
      const attempt = prepareLogArchiveReadinessAttempt(archive, owned, workingLock.workers);
      const pending = {
        ...owned,
        activation: { ...owned.activation, pendingRuntimeProbe: attempt, runtimeProof: undefined },
      };
      workingLock = { ...workingLock, logArchive: pending };
      await saveLockFile(workingLock, lockPath);
      const workersSubdomain = await getWorkersSubdomain();
      return {
        attempt,
        pending,
        input: {
          apiBaseUrl: resolveIssuerUrl(lockedConfig, { env, workersSubdomain }),
          environmentId: env,
          keysDir: keys.path,
          activeSlot: signing.activeSlot,
          activeKeyId: signing.activeKeyId,
          archive,
          owned: pending,
          attempt,
          onProgress: (message: string) => console.log(chalk.gray(message)),
        },
      };
    };
    const startUpdatedLogArchiveCheck = async () => {
      if (options.databaseOnly || options.dryRun) return;
      // The check after the UI Workers decides (it prepares and saves the attempt again); starting
      // early only saves time, so nothing here may stop the UI deployment.
      try {
        const { attempt, input } = await logArchiveReadinessInput();
        const sentAt = Date.now();
        startedLogArchiveCheck = {
          attempt,
          sentAt,
          proof: await timePhase('Starting the log archive check', () =>
            startLogArchiveReadiness(input)
          ),
        };
      } catch (error) {
        startedLogArchiveCheck = null;
        console.log(
          chalk.gray(
            `Log archive check could not start early (${error instanceof Error ? error.message : String(error)}); it runs after the UI Workers.`
          )
        );
      }
    };
    const verifyUpdatedLogArchive = async () => {
      if (options.databaseOnly || options.dryRun) return;
      // Timed as one step, so its wait (up to ~5 min) is not left outside the timed steps.
      await timePhase('Waiting for the log archive check', async () => {
        const { attempt, pending, input } = await logArchiveReadinessInput();
        const started =
          startedLogArchiveCheck?.attempt.attemptId === attempt.attemptId
            ? startedLogArchiveCheck
            : null;
        startedLogArchiveCheck = null;
        const proof =
          started?.proof ??
          (await waitForLogArchiveReadiness({
            ...input,
            ...(started ? { probeSentAt: started.sentAt } : {}),
          }));
        workingLock = {
          ...workingLock,
          logArchive: {
            ...pending,
            activation: {
              ...pending.activation,
              pendingRuntimeProbe: undefined,
              runtimeProof: proof,
            },
          },
        };
        await saveLockFile(workingLock, lockPath);
      });
    };

    // The migration plan addresses D1 targets by name, while the lock retains their immutable
    // provider IDs. Re-prove the complete topology after both locks are held and before persisting
    // `planned` or mutating any schema. This prevents a deleted resource from being silently
    // replaced by an unrelated same-name D1/KV/Queue between release planning and execution.
    const requiredQueues =
      lockedConfig.features.queue?.enabled === true ? getRequiredQueues(env) : [];
    const verifyQueues =
      requiredQueues.length > 0 || Object.keys(workingLock.queues ?? {}).length > 0;
    const requiredR2BucketNames = [
      ...new Set([
        ...Object.values(workingLock.r2 ?? {}).map((bucket) => bucket.name),
        ...getRequiredR2Buckets(env, {
          includeFeatureBuckets: lockedConfig.features.r2?.enabled === true,
          logArchiveBucketName: lockedConfig.logging?.archive.bucketName,
        }).map((bucket) => bucket.name),
      ]),
    ];
    const [liveDatabases, liveNamespaces, liveQueues, liveR2Buckets] = await Promise.all([
      listD1Databases(),
      listKVNamespaces(),
      verifyQueues ? listQueues({ strictOutput: true, requireIds: true }) : Promise.resolve([]),
      requiredR2BucketNames.length > 0
        ? listR2Buckets({ throwOnError: true })
        : Promise.resolve([]),
    ]);
    await Promise.all(
      Object.entries(workingLock.r2 ?? {}).map(([binding, bucket]) =>
        assertR2BucketOwnershipIdentity({
          ...bucket,
          environment: workingLock.env,
          binding,
        })
      )
    );
    assertUpdateCloudflareResourceIdentity({
      lock: workingLock,
      env,
      databases: liveDatabases,
      namespaces: liveNamespaces,
      queues: liveQueues,
      requiredQueues,
      r2Buckets: liveR2Buckets,
      requiredR2BucketNames,
    });

    // The set Setup verified for a same-version draft append. It travels with the handoff so Control,
    // which snapshots its own targets later, fails closed on any database outside it (for example a
    // tenant database provisioned after this check). Every other rollout carries none.
    let controlExpectedTargets: ReleaseRolloutExpectedTarget[] | undefined;
    if (sameVersionDraftAppend && controlManagedStreamIds.length > 0) {
      // Re-check under the locks, immediately before anything is persisted or handed off.
      controlExpectedTargets = await assertControlSnapshotMatchesLock({
        controlDatabaseId: workingLock.d1.CONTROL_DB!.id,
        environmentId: env,
        targets: physicalTargets,
        managedStreamIds: controlManagedStreamIds,
      });
    }

    workingLock = withReleaseUpdateState(workingLock, {
      targetVersion: productVersion,
      phase: 'planned',
      manifestChecksum,
      manualTargets: [...acknowledgedManualTargets],
    });
    await saveLockFile(workingLock, lockPath);

    const { controlSchemaTargets, remainingSetupTargets } =
      splitReleaseSchemaTargetsForControlHandoff(schemaExecutionState.automaticTargets);
    const migrationResults: Awaited<ReturnType<typeof applyReleaseSchemaUpdatePlan>>['results'] =
      [];
    const applySetupTargets = async (
      targets: ReleaseSchemaUpdatePlan['automaticTargets'],
      label: string
    ): Promise<void> => {
      if (targets.length === 0) return;
      const migrationSpinner = ora(label).start();
      const result = await applyReleaseSchemaUpdatePlan({
        plan: {
          ...schemaPlan,
          automaticTargets: targets,
          manualTargets: [],
          blockedTargets: [],
        },
        manifest: migrationExecutionManifest,
        migrationsRoot,
        concurrency: 2,
        backfillLegacyChecksums: !targetManifestResult.draft,
        requiredAppliedFilesByTarget: sameVersionDraftAppend?.recordedFilesByTarget,
        onProgress: (message) => {
          migrationSpinner.text = message;
        },
      });
      migrationResults.push(...result.results);
      if (!result.success) {
        migrationSpinner.fail('Database schema update failed');
        for (const failure of result.results.filter((item) => !item.success)) {
          console.error(chalk.red(`  ${failure.targetId}: ${failure.error ?? 'unknown error'}`));
        }
        throw new Error('release_setup_schema_update_failed');
      }
      migrationSpinner.succeed(label.replace(/\.\.\.$/u, ' complete'));
    };
    // Control applies the tenant-scoped databases of its managed streams. Their lock evidence is
    // what a later same-version draft append is checked against, so it is recorded only from
    // Control's own rollout record. A same-version append stops on any mismatch; a normal upgrade
    // keeps its earlier behaviour (a warning, old evidence left in place) so a finished migration
    // is not turned into a failure.
    const recordControlManagedSchemaTargets = async (): Promise<void> => {
      if (controlManagedStreamIds.length === 0) return;
      const operationId = workingLock.releaseUpdate?.controlOperationId;
      const controlDatabaseId = workingLock.d1.CONTROL_DB?.id;
      if (!operationId || !controlDatabaseId) {
        if (sameVersionDraftAppend)
          throw new Error('control_rollout_operation_required_for_evidence');
        return;
      }
      const recorded = await recordControlMigratedEvidence({
        lock: workingLock,
        controlDatabaseId,
        environmentId: env,
        operationId,
        targets: physicalTargets,
        managedStreamIds: controlManagedStreamIds,
        productVersion,
        manifestChecksum,
        manifest: migrationExecutionManifest,
        canonicalManifest: targetManifestResult.manifest,
        strict: sameVersionDraftAppend !== undefined,
      });
      for (const warning of recorded.warnings) {
        console.log(chalk.yellow(`  Control migration evidence was not recorded: ${warning}`));
      }
      if (recorded.recordedTargetIds.length === 0) return;
      workingLock = recorded.lock;
      // The append records Control's databases against the pending-only manifest. A database the
      // lock had no evidence for would get a pending-only (or empty) list; replace it with its own
      // recorded history, checked against the full stream.
      const repaired = await adoptControlGeneratedSchemaTargets({
        lock: workingLock,
        targets: physicalTargets,
        manifest: targetManifestResult.manifest,
        manifestChecksum,
        readHistory: readD1AppliedMigrationHistory,
      });
      workingLock = repaired.lock;
      await saveLockFile(workingLock, lockPath);
    };
    const baseAppliedTargetIds = [
      ...new Set([
        ...(resumableRelease?.appliedTargets ?? []),
        ...acknowledgedManualTargets,
        ...schemaPlan.targets
          .filter((target) => !target.requiresAction)
          .map((target) => target.target.id),
      ]),
    ];
    const operatorTargetIds = new Set([
      ...acknowledgedManualTargets,
      ...schemaPlan.targets
        .filter((target) => !target.requiresAction && !target.target.automatic)
        .map((target) => target.target.id),
    ]);

    await applySetupTargets(controlSchemaTargets, 'Updating the Control database schema...');
    let appliedTargetIds = [
      ...new Set([...baseAppliedTargetIds, ...migrationResults.map((result) => result.targetId)]),
    ];
    workingLock = withSchemaTargetStates(workingLock, {
      targetIds: appliedTargetIds,
      manualTargetIds: operatorTargetIds,
      productVersion,
      manifestChecksum,
      targetStreamIds: new Map(physicalTargets.map((target) => [target.id, target.streamId])),
      manifest: migrationExecutionManifest,
      preserveExistingFiles: true,
      canonicalManifest: targetManifestResult.manifest,
    });
    workingLock = withReleaseUpdateState(workingLock, {
      targetVersion: productVersion,
      phase: 'control_handoff',
      manifestChecksum,
      appliedTargets: appliedTargetIds,
      manualTargets: [...acknowledgedManualTargets],
    });
    await saveLockFile(workingLock, lockPath);

    const controlDatabase = workingLock.d1.CONTROL_DB;
    let migrationReleaseArtifact: MigrationReleaseArtifactPlan | undefined;

    const deploymentGroups = splitReleaseDeploymentForControlCoordinator(componentsToUpdate);
    // Worker deployment state shared by the early ar-control deployment and the regular
    // deployment below. Ownership, the token checkpoint and the build are created on first use
    // and reused, so ar-control is never prepared, built or deployed twice. Deploy options are
    // not shared: each stage builds its own from the lock and keys as they are at that point.
    let workerOwnershipState: Awaited<ReturnType<typeof prepareManagedWorkerScriptOwnership>>;
    const ensureWorkerOwnership = async (): Promise<typeof workerOwnershipState> => {
      if (workerOwnershipState) return workerOwnershipState;
      const prepared = await prepareManagedWorkerScriptOwnership({
        lock: workingLock,
        lockPath,
        // Ownership checkpoints are written during later deployments, after workingLock has been
        // replaced several times; they must land on (and save) the lock as it is then.
        currentLock: () => workingLock,
        targets: [
          ...componentsToUpdate.map((component) => ({
            component,
            workerName: getWorkerName(env, component),
          })),
          ...uiComponentsToUpdate.map((component) => ({
            component,
            workerName: `${env}-${component}`,
          })),
        ],
      });
      if (prepared.changed) {
        workingLock = prepared.lock;
        await saveLockFile(workingLock, lockPath);
      }
      workerOwnershipState = prepared;
      return prepared;
    };
    let controlTokenGenerationCheckpointState:
      | { value: Awaited<ReturnType<typeof checkpointReadyControlTokenGenerationForRedeploy>> }
      | undefined;
    const ensureControlTokenGenerationCheckpoint = async () => {
      controlTokenGenerationCheckpointState ??= {
        value:
          !options.dryRun && componentsToUpdate.includes('ar-control')
            ? await checkpointReadyControlTokenGenerationForRedeploy({
                environmentId: env,
                rootDir: baseDir,
                config,
                lock: workingLock,
              })
            : null,
      };
      return controlTokenGenerationCheckpointState.value;
    };
    let packagesBuilt = false;
    const buildPackagesOnce = async (): Promise<void> => {
      if (options.skipBuild || packagesBuilt) return;
      const buildSpinner = ora('Building packages...').start();

      const buildResult = await buildApiPackages({
        rootDir: resolve(baseDir),
        onProgress: (msg) => {
          buildSpinner.text = msg;
        },
      });

      if (!buildResult.success) {
        buildSpinner.fail('Build failed');
        console.error(chalk.red(`\nError: ${buildResult.error}`));
        throw new Error(`worker_build_failed:${buildResult.error ?? 'unknown'}`);
      }

      packagesBuilt = true;
      buildSpinner.succeed('Build complete');
    };
    // Builds deploy options for `components` from the lock and generated configs as they are now.
    const buildDeployOptions = async (
      components: readonly WorkerComponent[],
      existingLookupComponents: readonly WorkerComponent[]
    ): Promise<DeployOptions> => {
      const workerOwnership = await ensureWorkerOwnership();
      const keysDirectory = findKeysDirectory({
        env,
        sourceDir: baseDir,
        keysBaseDir: process.cwd(),
      });
      if (keysDirectory) {
        await ensureSupplementalKeyFiles(keysDirectory.path);
      }
      const deploymentSecrets = await loadDeploySecretsFromKeys(
        keysDirectory?.path,
        [...components],
        {
          rootDir: baseDir,
          env,
          replicationWriter: config.features.replicationWriter !== undefined,
        }
      );
      const deploymentControlDatabase = workingLock.d1.CONTROL_DB;
      if (!deploymentControlDatabase) {
        throw new Error('control_database_required_for_worker_deployment_lease');
      }

      const deployOptions: DeployOptions = {
        env,
        rootDir: resolve(baseDir),
        maxRetries: 3,
        retryDelayMs: 1000,
        concurrency: 2,
        deploymentStrategy: 'auto',
        existingComponents: CORE_WORKER_COMPONENTS.filter(
          (component) => workingLock.workers?.[component] !== undefined
        ),
        expectedWorkerVersionIds: Object.fromEntries(
          Object.entries(workingLock.workers ?? {}).map(([component, worker]) => [
            component,
            worker.cloudflareVersionId,
          ])
        ),
        secrets: deploymentSecrets,
        replicationWriter: config.features.replicationWriter !== undefined,
        ...lookupHmacDeployOptions(workingLock.controlKeyState?.lookupHmac),
        deploymentLease: {
          controlDatabaseId: deploymentControlDatabase.id,
          environmentId: env,
          actorId: 'setup:update',
          accountId: config.cloudflare?.accountId,
          required: true,
        },
        cleanupLegacyStaticSecrets: true,
        deployConfigLockProof: deployConfigLock!.proof,
        workerScriptOwnership: workerOwnership.guard,
        onProgress: (msg) => console.log(chalk.gray(`  ${msg}`)),
        onError: (component, error) => {
          console.error(chalk.red(`  ❌ Error in ${component}: ${error.message}`));
        },
      };
      if (!options.dryRun) {
        // Only `existingLookupComponents` are looked up remotely; Workers outside that set keep the
        // lock-recorded state the options started from, so smoke-binding bootstrap and strategy
        // decisions still see the real environment without querying unsynced Worker configs.
        const lookedUp = await resolveExistingWorkerComponents(deployOptions, [
          ...existingLookupComponents,
        ]);
        deployOptions.existingComponents = [
          ...new Set([
            ...lookedUp,
            ...(deployOptions.existingComponents ?? []).filter(
              (component) => !existingLookupComponents.includes(component)
            ),
          ]),
        ];
        // A required secret must be distributed now or already be bound to the Worker. Checked for
        // every Worker in `components` before the first one deploys (deployAll checks each group too).
        await assertRequiredWorkerSecrets(deployOptions, [...components]);
      }
      return deployOptions;
    };
    // ar-control is deployed (once) ahead of every other Worker. When the handoff needs a new
    // Control, this runs before the handoff row exists; otherwise at the regular point below.
    const controlCoordinatorDeployment = createControlCoordinatorDeployer<
      DeployOptions,
      DeploymentSummary
    >({
      deploy: async (deployOptions) => {
        const controlTokenGenerationCheckpoint = await ensureControlTokenGenerationCheckpoint();
        console.log(
          chalk.gray(
            '  Deploying ar-control first so in-flight provisioning can safely converge...'
          )
        );
        const coordinatorSummary = await deployAll(deployOptions, deploymentGroups.coordinator);
        if (coordinatorSummary.failedCount > 0) return coordinatorSummary;
        const controlDeployment = coordinatorSummary.results.find(
          (result) => result.component === 'ar-control' && result.success
        );
        if (!controlDeployment?.cloudflareVersionId) {
          throw new Error('control_worker_redeploy_version_missing');
        }
        const controlGenerationVisibility = await waitForWorkerDeploymentsReady({
          targets: [
            {
              workerName: controlDeployment.workerName,
              deployedAt: controlDeployment.deployedAt,
              expectedVersionId: controlDeployment.cloudflareVersionId,
            },
          ],
        });
        if (!controlGenerationVisibility.ready) {
          throw new Error(
            `control_worker_redeploy_generation_not_visible:${controlGenerationVisibility.error ?? 'unknown'}`
          );
        }
        await commitReadyControlTokenGenerationRedeploy({
          environmentId: env,
          checkpoint: controlTokenGenerationCheckpoint,
          deployedVersionId: controlDeployment?.cloudflareVersionId,
        });
        workingLock = updateLockWithDeploymentsAndVersions(
          workingLock,
          coordinatorSummary.results,
          localVersions
        );
        return coordinatorSummary;
      },
    });
    // The Control that reads the migration release artifact must understand its format, and the
    // release is only readable by a Control built from the same source as its manifest. A deployed
    // Control from the previous release cannot parse a manifest format introduced by this one and
    // would terminally block every managed target. So the new ar-control is deployed after the
    // Control schema (its only database) is applied and before the release is activated and the
    // rollout row is created. Only ar-control's own configuration is refreshed here; the other
    // Workers and setup-owned schemas follow the regular path after the handoff.
    const deployControlBeforeHandoff = async (): Promise<DeploymentSummary> => {
      const controlSpinner = ora('Preparing ar-control for the migration handoff...').start();
      try {
        const refreshed = await refreshWorkerDeploymentArtifacts({
          baseDir,
          env,
          config,
          lock: workingLock,
          lockPath,
          components: ['ar-control'],
          registeredBy: 'setup:update',
          onProgress: (message) => {
            controlSpinner.text = message;
          },
        });
        workingLock = refreshed.lock;
        controlSpinner.succeed('ar-control configuration refreshed');
      } catch (error) {
        controlSpinner.fail('ar-control configuration refresh failed');
        console.error(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
        if (
          error instanceof Error &&
          error.message.startsWith('control_generated_d1_binding_not_ready:')
        )
          console.error(
            chalk.yellow(
              `  Control requested a database that is not provisioned yet. Run \`authrim-setup control-provision --env ${env}\`, then run this update again.`
            )
          );
        throw error instanceof Error
          ? error
          : new Error('control_coordinator_refresh_failed', { cause: error });
      }
      await ensureWorkerOwnership();
      await ensureControlTokenGenerationCheckpoint();
      await buildPackagesOnce();
      // Only ar-control is deployed here, so its secrets and existing-script lookups are scoped to
      // it; the other Workers' configuration has not been refreshed yet.
      const coordinatorSummary = await controlCoordinatorDeployment.deployEarly(() =>
        buildDeployOptions(['ar-control'], ['ar-control'])
      );
      if (coordinatorSummary.failedCount > 0) {
        const failures = coordinatorSummary.results
          .filter((result) => !result.success)
          .map((result) => `${result.component}: ${result.error ?? 'unknown error'}`);
        console.error(
          chalk.red(
            `\nar-control could not be deployed. No migration release was activated and no Control handoff was created; run this update again to resume.\n  ${failures.join('\n  ')}`
          )
        );
        throw new Error(`control_coordinator_deploy_before_handoff_failed:${failures.join(',')}`);
      }
      await saveLockFile(workingLock, lockPath);
      return coordinatorSummary;
    };

    const publishRelease = async (): Promise<MigrationReleaseArtifactPlan | undefined> => {
      if (!hasReleaseSchemaDelta && priorControlManagedStreamIds.length === 0) return undefined;
      const migrationReleaseBucket = workingLock.r2?.MIGRATION_RELEASES;
      if (!controlDatabase) throw new Error('control_database_required_for_release_publication');
      if (!migrationReleaseBucket) {
        throw new Error('migration_release_bucket_required_for_release_publication');
      }
      const releasePublicationSpinner = ora('Publishing migration release artifact...').start();
      try {
        const verifyMigrationBucketOwnership = () =>
          assertR2BucketOwnershipForUse({
            ...migrationReleaseBucket,
            environment: env,
            binding: 'MIGRATION_RELEASES',
          });
        await timePhase('Migration artifact: bucket ownership check (before upload)', () =>
          verifyMigrationBucketOwnership()
        );
        const publication = await publishAndActivateMigrationRelease({
          migrationsRoot,
          manifest: migrationArtifactManifest,
          draft: targetManifestResult.draft,
          bucketName: migrationReleaseBucket.name,
          controlDatabaseId: controlDatabase.id,
          environmentId: env,
          actorId: 'setup:update',
          verifyBucketOwnership: verifyMigrationBucketOwnership,
          onProgress: (message) => {
            releasePublicationSpinner.text = message;
          },
        });
        releasePublicationSpinner.succeed(
          `Migration release ${publication.artifact.releaseId} published (${publication.artifact.streamIds.length} D1 streams)`
        );
        return publication.artifact;
      } catch (error) {
        releasePublicationSpinner.fail('Migration release publication failed');
        throw error;
      }
    };
    const createInitialHandoff = async (
      published: MigrationReleaseArtifactPlan | undefined
    ): Promise<void> => {
      if (controlManagedStreamIds.length === 0) return;
      if (!controlDatabase || !published) {
        throw new Error('release_rollout_handoff_prerequisite_missing');
      }
      const handoff = await createReleaseRolloutHandoff({
        controlDatabaseId: controlDatabase.id,
        environmentId: env,
        sourceVersion: resumableRelease?.previousProductVersion ?? workingLock.productVersion,
        targetVersion: productVersion,
        artifact: published,
        manifest: targetManifestResult.manifest,
        managedStreamIds: controlManagedStreamIds,
        expectedTargets: controlExpectedTargets,
        // This is the first handoff call of this run and `controlExpectedTargets` was just
        // re-verified against the lock, so it alone may re-arm a rollout Control blocked on a
        // target set mismatch in an earlier run. The later call in awaitControlManagedReleaseRollout
        // never does: a block found within this run needs a new run to recompute the set.
        rearmBlockedTargetSetMismatch: true,
        actorId: 'setup:update',
      });
      workingLock = withReleaseUpdateState(workingLock, {
        targetVersion: productVersion,
        phase: 'control_handoff',
        manifestChecksum,
        appliedTargets: appliedTargetIds,
        manualTargets: [...acknowledgedManualTargets],
        controlOperationId: handoff.operationId,
        controlManifestDigest: published.manifestDigest,
        controlCompletedTargets: handoff.completedTargets,
        controlTotalTargets: handoff.totalTargets,
        controlManagedStreamIds,
      });
      await saveLockFile(workingLock, lockPath);
    };
    // Deploying ar-control first (when required) is skipped in the sequence for database-only
    // updates, runs without managed streams, and resumed updates that already own a handoff row.
    const sequence = await runControlRolloutHandoffSequence({
      deployControlFirst,
      deployControl: deployControlBeforeHandoff,
      publishRelease,
      createHandoff: createInitialHandoff,
    });
    migrationReleaseArtifact = sequence.published;

    await applySetupTargets(remainingSetupTargets, 'Updating setup-owned database schemas...');
    appliedTargetIds = [
      ...new Set([...baseAppliedTargetIds, ...migrationResults.map((result) => result.targetId)]),
    ];
    workingLock = withSchemaTargetStates(workingLock, {
      targetIds: appliedTargetIds,
      manualTargetIds: operatorTargetIds,
      productVersion,
      manifestChecksum,
      targetStreamIds: new Map(physicalTargets.map((target) => [target.id, target.streamId])),
      manifest: migrationExecutionManifest,
      preserveExistingFiles: true,
      canonicalManifest: targetManifestResult.manifest,
    });
    workingLock = withReleaseUpdateState(workingLock, {
      targetVersion: productVersion,
      phase: controlManagedStreamIds.length > 0 ? 'control_handoff' : 'schema_applied',
      manifestChecksum,
      appliedTargets: appliedTargetIds,
      manualTargets: [...acknowledgedManualTargets],
    });
    await saveLockFile(workingLock, lockPath);

    const workerOwnership = await ensureWorkerOwnership();

    // The background presets are put again on every update, Workers or not, so one that failed
    // last time (a passing R2 error) is filled in by simply running update again.
    if (!options.databaseOnly) {
      const presetSpinner = ora('Publishing Login UI background presets...').start();
      const presets = await publishLoginUiPresetsToEnvironment({
        baseDir,
        environment: env,
        bucket: workingLock.r2?.PUBLIC_ASSETS,
        recordObjectKeys: async (keys) => {
          workingLock = withR2SetupObjectKeys(workingLock, 'PUBLIC_ASSETS', keys);
          await saveLockFile(workingLock, lockPath);
        },
        onProgress: (message) => {
          presetSpinner.text = message;
        },
        onWarning: (message) => presetSpinner.warn(message),
      });
      if (presets?.published.length) {
        presetSpinner.succeed(`Published ${presets.published.length} Login UI background presets`);
      } else if (presets) {
        presetSpinner.info(
          presets.skipped === 'no_bucket'
            ? 'Login UI background presets skipped (no PUBLIC_ASSETS bucket)'
            : 'No Login UI background presets to publish'
        );
      }
    }

    // Where each Worker custom domain of the Workers in this update stands, before either the
    // UI-only or the full path deploys anything. It never stops the update.
    if (options.databaseOnly !== true) {
      await printCustomDomainPrecheck(config, [...componentsToUpdate, ...uiComponentsToUpdate]);
    }

    if (componentsToUpdate.length === 0) {
      if (controlManagedStreamIds.length > 0) {
        if (!controlDatabase || !migrationReleaseArtifact) {
          throw new Error('release_rollout_handoff_prerequisite_missing');
        }
        const observation = await awaitControlManagedReleaseRollout({
          controlDatabaseId: controlDatabase.id,
          environmentId: env,
          sourceVersion: resumableRelease?.previousProductVersion ?? workingLock.productVersion,
          productVersion,
          manifestChecksum,
          manifest: targetManifestResult.manifest,
          artifact: migrationReleaseArtifact,
          managedStreamIds: controlManagedStreamIds,
          expectedTargets: controlExpectedTargets,
          lock: workingLock,
          lockPath,
          executeTargetsAsSetup: setupReleaseTargetExecutor({
            lock: workingLock,
            env,
            controlDatabaseId: controlDatabase.id,
            accountId: config.cloudflare?.accountId,
          }),
        });
        workingLock = observation.lock;
        if (!observation.ready) {
          console.log(
            chalk.cyan(
              '\nDatabase migration continues safely in Control. Run this update again later to resume Worker activation.'
            )
          );
          return;
        }
        await recordControlManagedSchemaTargets();
      }
      const retainedWorkerVersion = options.databaseOnly
        ? workingLock.productVersion
        : productVersion;
      const lockedWorkers = Object.values(workingLock.workers ?? {}).filter(
        (worker) => worker.version === retainedWorkerVersion
      );
      const workersWithoutExactVersion = lockedWorkers.filter(
        (worker) => !worker.cloudflareVersionId
      );
      if (workersWithoutExactVersion.length > 0) {
        throw new Error(
          `worker_deployment_exact_version_unavailable:${workersWithoutExactVersion
            .map((worker) => worker.name)
            .join(',')}`
        );
      }
      const verificationSpinner = ora('Verifying existing Worker deployments...').start();
      const deploymentVerification = await waitForWorkerDeploymentsReady({
        targets: lockedWorkers.map((worker) => ({
          workerName: worker.name,
          deployedAt: worker.deployedAt,
          expectedVersionId: worker.cloudflareVersionId,
        })),
        onProgress: (message) => {
          verificationSpinner.text = message;
        },
      });
      if (!deploymentVerification.ready) {
        verificationSpinner.fail('Existing Worker deployment verification failed');
        console.error(chalk.red(deploymentVerification.error ?? 'unknown verification error'));
        throw new Error(
          `existing_worker_deployment_verification_failed:${deploymentVerification.error ?? 'unknown'}`
        );
      }
      const workersSubdomain = await getWorkersSubdomain();
      const httpTargets = buildWorkerHttpReadinessTargets(
        lockedWorkers.map((worker) => ({ workerName: worker.name })),
        workersSubdomain,
        { workersDevEnabled: !config.urls?.api?.custom }
      );
      if (httpTargets.length > 0) {
        const httpResult = await waitForWorkerHttpReady({ targets: httpTargets });
        if (!httpResult.ready) {
          verificationSpinner.fail('Existing Worker HTTP health checks failed');
          console.error(chalk.red(httpResult.error ?? 'unknown health-check error'));
          throw new Error(`existing_worker_http_health_failed:${httpResult.error ?? 'unknown'}`);
        }
      }
      verificationSpinner.succeed('Existing Worker deployments are healthy');
      await startUpdatedLogArchiveCheck();
      try {
        workingLock = await deployReleaseUiWorkers({
          env,
          baseDir,
          config,
          lock: workingLock,
          lockPath,
          components: uiComponentsToUpdate,
          productVersion,
          release: targetManifestResult.manifest,
          skipBuild: options.skipBuild === true,
          deployConfigLockProof: deployConfigLock!.proof,
          workerScriptOwnership: workerOwnership.guard,
        });
      } catch (error) {
        verificationSpinner.fail('UI Worker release deployment failed');
        console.error(chalk.red(error instanceof Error ? error.message : String(error)));
        throw error instanceof Error
          ? error
          : new Error('ui_worker_release_deployment_failed', { cause: error });
      }
      await verifyUpdatedLogArchive();
      if (!controlDatabase && workingLock.releaseUpdate?.controlOperationId) {
        throw new Error('control_database_required_for_release_rollout_completion');
      }
      if (controlDatabase) {
        await completeControlManagedReleaseRollout({
          controlDatabaseId: controlDatabase.id,
          environmentId: env,
          operationId: workingLock.releaseUpdate?.controlOperationId,
        });
        await finalizeDeferredInstalledControlReleaseRollout({
          controlDatabaseId: controlDatabase.id,
          environmentId: env,
          rollout: recoveredRollout.installedRolloutToFinalize,
        });
      }
      workingLock = withReleaseUpdateState(workingLock, {
        targetVersion: productVersion,
        phase: options.databaseOnly ? 'database_only_verified' : 'verified',
        manifestChecksum,
      });
      await saveLockFile(workingLock, lockPath);
      console.log(
        chalk.green(
          options.databaseOnly
            ? `\n✅ Database schemas are at ${productVersion}; Workers remain at ${retainedWorkerVersion}.`
            : '\n✅ Database schemas and all enabled Workers are at the target release.'
        )
      );
      return;
    }

    // Regenerate from the schema-applied lock before copying to deploy locations.
    const wranglerSpinner = ora('Refreshing wrangler configs...').start();
    try {
      const projected = await refreshLockFromControlGeneratedState({
        lock: workingLock,
        environmentId: env,
      });
      workingLock = projected.lock;
      await saveLockFile(workingLock, lockPath);
      wranglerSpinner.text = `Loaded Control DB bindings (+${projected.added.length} ~${projected.changed.length} -${projected.removed.length})`;
      if (projected.pending.length > 0) {
        console.warn(
          chalk.yellow(
            `  Skipped ${projected.pending.length} shard database(s) still being created: ${projected.pending.join(', ')}`
          )
        );
      }
    } catch (error) {
      wranglerSpinner.fail('Control DB generated-state projection failed');
      console.error(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
      throw error instanceof Error
        ? error
        : new Error('control_generated_state_projection_failed', { cause: error });
    }
    // AUTHRIM_TOKEN_FAMILY_ID: generated once and kept in the lock before any Worker is
    // generated with it (never printed).
    workingLock = await ensureLockTokenFamilyIdPersisted(workingLock, lockPath);
    const deploymentResourceIds = await buildWorkerDeploymentResourceIds({
      lock: workingLock,
      config,
      environmentId: env,
      onProgress: (message) => {
        wranglerSpinner.text = message;
      },
    });
    const masterResult = await saveMasterWranglerConfigs(config, deploymentResourceIds, {
      baseDir,
      env,
      onProgress: (msg) => {
        wranglerSpinner.text = msg;
      },
    });
    if (!masterResult.success) {
      wranglerSpinner.fail('Wrangler config generation failed');
      console.error(chalk.red(`\nErrors: ${masterResult.errors.join(', ')}`));
      throw new Error(`wrangler_config_generation_failed:${masterResult.errors.join(',')}`);
    }
    const controlDatabaseId = workingLock.d1?.CONTROL_DB?.id;
    if (!controlDatabaseId) {
      wranglerSpinner.fail('CONTROL_DB is required for desired Worker inventory');
      throw new Error('control_database_required_for_desired_worker_inventory');
    }
    try {
      const inventory = await compileControlWorkerInventoryFromArtifacts({
        baseDir,
        environmentId: env,
        environmentName: env,
        components: CORE_WORKER_COMPONENTS,
        artifactPaths: masterResult.files,
      });
      await registerControlWorkerInventory({
        controlDatabaseName: controlDatabaseId,
        records: inventory,
        environmentBootstrap: {
          defaultResidencyPolicyId: config.profiles.defaults.residency,
          automaticProvisioning: config.controlPlane?.automaticProvisioning === true,
        },
        registeredBy: 'setup:update',
        onProgress: (message) => {
          wranglerSpinner.text = message;
        },
      });
      const externalSources = await discoverExternalCapabilities({ baseDir });
      const pluginBundleBucket = workingLock.r2?.PLUGIN_BUNDLES;
      const verifyPluginBundleOwnership = pluginBundleBucket
        ? () =>
            assertR2BucketOwnershipForUse({
              ...pluginBundleBucket,
              environment: env,
              binding: 'PLUGIN_BUNDLES',
            })
        : undefined;
      if (config.features.pluginDynamicWorkers.enabled) {
        if (!pluginBundleBucket) throw new Error('plugin_bundle_bucket_required');
        await verifyPluginBundleOwnership!();
      }
      await publishDynamicPluginWorkerBundles({
        baseDir,
        enabled: config.features.pluginDynamicWorkers.enabled,
        sources: externalSources,
        bucketName: pluginBundleBucket?.name,
        pluginRunnerDatabaseId: workingLock.d1?.PLUGIN_RUNNER_DB?.id,
        verifyBucketOwnership: verifyPluginBundleOwnership,
        onProgress: (message) => {
          wranglerSpinner.text = message;
        },
      });
      await registerExternalCapabilities({
        controlDatabaseName: controlDatabaseId,
        environmentId: env,
        sources: externalSources,
        registeredBy: 'setup:update',
      });
    } catch (error) {
      wranglerSpinner.fail('Desired Worker inventory registration failed');
      console.error(chalk.red(`  ${error instanceof Error ? error.message : String(error)}`));
      throw error instanceof Error
        ? error
        : new Error('desired_worker_inventory_registration_failed', { cause: error });
    }
    const syncResult = await syncWranglerConfigs({
      baseDir,
      env,
      packagesDir: join(baseDir, 'packages'),
      force: true,
      dryRun: false,
      onProgress: (msg) => {
        wranglerSpinner.text = msg;
      },
    });
    if (!syncResult.success && syncResult.errors.length > 0) {
      wranglerSpinner.fail('Wrangler config sync failed');
      console.error(chalk.red(`\nErrors: ${syncResult.errors.join(', ')}`));
      throw new Error(`wrangler_config_sync_failed:${syncResult.errors.join(',')}`);
    }
    wranglerSpinner.succeed(`Refreshed ${syncResult.synced.length} wrangler config(s)`);

    await ensureControlTokenGenerationCheckpoint();

    // Build packages (unless skipped, or already built for the early ar-control deployment)
    await buildPackagesOnce();

    // Deploy workers
    console.log(chalk.bold('\n🚀 Deploying workers...\n'));
    // Fresh options for the whole update, built after the full config sync and build. They record
    // the ar-control version deployed earlier (if any) as the current one.
    const deployOptions = await buildDeployOptions(componentsToUpdate, CORE_WORKER_COMPONENTS);

    if (componentsToUpdate.includes('ar-router') && existsSync(envPaths.config)) {
      const missingUiBindingTargets = await resolveMissingUiWorkerBindingTargets(deployOptions, {
        loginUi: lockedConfig.components.loginUi ?? true,
        adminUi: lockedConfig.components.adminUi ?? true,
      });
      if (missingUiBindingTargets.loginUi || missingUiBindingTargets.adminUi) {
        const placeholderSummary = await deployUiWorkerBindingTargets(
          {
            ...deployOptions,
            apiBaseUrl: resolveIssuerUrl(lockedConfig, { env }),
          },
          missingUiBindingTargets
        );
        if (placeholderSummary.failedCount > 0) {
          console.error(chalk.red('UI Worker binding-target deployment failed'));
          throw new Error('ui_worker_binding_target_deployment_failed');
        }
      }
    }

    let controlRolloutReady = false;
    const ensureControlRolloutReady = async (): Promise<boolean> => {
      if (controlRolloutReady || controlManagedStreamIds.length === 0) return true;
      if (!controlDatabase || !migrationReleaseArtifact) {
        throw new Error('release_rollout_handoff_prerequisite_missing');
      }
      const coordinator = workingLock.workers?.['ar-control'];
      if (!coordinator || coordinator.version !== productVersion) {
        throw new Error('release_rollout_control_coordinator_not_updated');
      }
      const coordinatorReady = await waitForWorkerDeploymentsReady({
        targets: [
          {
            workerName: coordinator.name,
            deployedAt: coordinator.deployedAt,
            expectedVersionId: coordinator.cloudflareVersionId,
          },
        ],
      });
      if (!coordinatorReady.ready) {
        throw new Error(
          `release_rollout_control_coordinator_not_ready:${coordinatorReady.error ?? 'unknown'}`
        );
      }
      const coordinatorWorkersSubdomain = await getWorkersSubdomain();
      const coordinatorHttpTargets = buildWorkerHttpReadinessTargets(
        [{ workerName: coordinator.name }],
        coordinatorWorkersSubdomain,
        { workersDevEnabled: !config.urls?.api?.custom }
      );
      if (coordinatorHttpTargets.length > 0) {
        const coordinatorHttp = await waitForWorkerHttpReady({ targets: coordinatorHttpTargets });
        if (!coordinatorHttp.ready) {
          throw new Error(
            `release_rollout_control_coordinator_not_healthy:${coordinatorHttp.error ?? 'unknown'}`
          );
        }
      }
      const observation = await awaitControlManagedReleaseRollout({
        controlDatabaseId: controlDatabase.id,
        environmentId: env,
        sourceVersion: resumableRelease?.previousProductVersion ?? workingLock.productVersion,
        productVersion,
        manifestChecksum,
        manifest: targetManifestResult.manifest,
        artifact: migrationReleaseArtifact,
        managedStreamIds: controlManagedStreamIds,
        expectedTargets: controlExpectedTargets,
        lock: workingLock,
        lockPath,
        executeTargetsAsSetup: setupReleaseTargetExecutor({
          lock: workingLock,
          env,
          controlDatabaseId: controlDatabase.id,
          accountId: config.cloudflare?.accountId,
        }),
      });
      workingLock = observation.lock;
      controlRolloutReady = observation.ready;
      if (observation.ready) await recordControlManagedSchemaTargets();
      return observation.ready;
    };
    // An update is also how an environment recovers a sending domain that could not be registered
    // earlier. It never stops the update.
    const sendingDomain = await ensureEmailSendingDomainForDeploy({
      email: config.features?.email,
      // Nothing is deployed on a dry run, a database-only update or an empty update.
      dryRun:
        Boolean(options.dryRun) || options.databaseOnly === true || componentsToUpdate.length === 0,
      resume: false,
    });
    if (sendingDomain) {
      const message = emailSendingDomainMessage(sendingDomain);
      const line = t(message.key, message.params);
      console.log(message.level === 'ok' ? chalk.green(line) : chalk.yellow(line));
    }

    let summary: DeploymentSummary;
    if (!options.dryRun && deploymentGroups.coordinator.length > 0) {
      // No-op when ar-control was already deployed ahead of the migration handoff.
      const coordinatorSummary = await controlCoordinatorDeployment.deployRegular(deployOptions);
      if (coordinatorSummary.failedCount > 0) {
        summary = coordinatorSummary;
      } else {
        if (!(await ensureControlRolloutReady())) {
          console.log(
            chalk.cyan(
              '\nDatabase migration continues safely in Control. Run this update again later to resume Worker activation.'
            )
          );
          return;
        }
        let remainingSummary: DeploymentSummary;
        try {
          remainingSummary = await deployAll(deployOptions, deploymentGroups.remaining);
        } catch (error) {
          if (!isWorkerDeploymentLeaseBusy(error)) throw error;
          console.log(
            chalk.gray(
              '  Waiting for the updated Control coordinator to release superseded provisioning leases...'
            )
          );
          await waitForControlCoordinatorSettlement();
          remainingSummary = await deployAll(deployOptions, deploymentGroups.remaining);
        }
        summary = mergeDeploymentSummaries(coordinatorSummary, remainingSummary);
      }
    } else {
      if (!(await ensureControlRolloutReady())) {
        console.log(
          chalk.cyan(
            '\nDatabase migration continues safely in Control. Run this update again later to resume Worker activation.'
          )
        );
        return;
      }
      summary = await deployAll(deployOptions, componentsToUpdate);
    }

    // Update lock file with new versions
    if (summary.results.some((result) => result.success)) {
      workingLock = updateLockWithDeploymentsAndVersions(
        workingLock,
        summary.results,
        localVersions
      );
    }

    if (summary.failedCount > 0) {
      console.error(
        chalk.red(
          `\nWorker activation failed: ${summary.successCount}/${summary.totalComponents} updated, ${summary.failedCount} failed`
        )
      );
      for (const result of summary.results.filter((candidate) => !candidate.success)) {
        console.error(chalk.red(`  • ${result.component}: ${result.error ?? 'unknown error'}`));
      }
      // Successful components remain checkpointed for an idempotent resume, but a partial
      // activation is never a successful CLI operation. In particular, the Web wrapper must not
      // mistake the retained control_handoff phase for a healthy in-progress database rollout.
      throw new Error(`release_worker_deployment_failed:${summary.failedCount}`);
    }

    if (!options.dryRun) {
      const verificationSpinner = ora('Verifying Worker deployments...').start();
      const verificationResult = await waitForWorkerDeploymentsReady({
        targets: summary.results
          .filter((result) => result.success)
          .map((result) => ({
            workerName: result.workerName,
            deployedAt: result.deployedAt,
            expectedVersionId: result.cloudflareVersionId,
          })),
        onProgress: (msg) => {
          verificationSpinner.text = msg;
        },
      });
      if (verificationResult.ready) {
        verificationSpinner.succeed('Worker deployments are visible');
      } else {
        verificationSpinner.fail('Worker deployments did not become visible');
        console.error(chalk.red(`  ${verificationResult.error || 'unknown verification error'}`));
        throw new Error(
          `worker_deployment_verification_failed:${verificationResult.error ?? 'unknown'}`
        );
      }

      const workersSubdomain = await getWorkersSubdomain();
      const workersDevEnabled = !lockedConfig.urls?.api?.custom;
      const workerHttpTargets = buildWorkerHttpReadinessTargets(
        summary.results.filter((result) => result.success),
        workersSubdomain,
        { workersDevEnabled }
      );
      if (workerHttpTargets.length > 0) {
        const httpSpinner = ora('Verifying Worker HTTP health...').start();
        const httpResult = await waitForWorkerHttpReady({
          targets: workerHttpTargets,
          onProgress: (msg) => {
            httpSpinner.text = msg;
          },
        });
        if (httpResult.ready) {
          httpSpinner.succeed('Worker HTTP health checks passed');
        } else {
          httpSpinner.fail('Worker HTTP health checks failed');
          console.error(chalk.red(`  ${httpResult.error || 'unknown health check error'}`));
          throw new Error(`worker_http_health_failed:${httpResult.error ?? 'unknown'}`);
        }
      }
      workingLock = withReleaseUpdateState(workingLock, {
        targetVersion: productVersion,
        phase: 'workers_deployed',
        manifestChecksum,
      });
      await saveLockFile(workingLock, lockPath);
      console.log(
        chalk.gray(`\n  Lock file updated after identity and health checks: ${lockPath}`)
      );
      await startUpdatedLogArchiveCheck();
      try {
        workingLock = await deployReleaseUiWorkers({
          env,
          baseDir,
          config,
          lock: workingLock,
          lockPath,
          components: uiComponentsToUpdate,
          productVersion,
          release: targetManifestResult.manifest,
          skipBuild: options.skipBuild === true,
          deployConfigLockProof: deployConfigLock!.proof,
          workerScriptOwnership: workerOwnership.guard,
        });
      } catch (error) {
        verificationSpinner.fail('UI Worker release deployment failed');
        console.error(chalk.red(error instanceof Error ? error.message : String(error)));
        throw error instanceof Error
          ? error
          : new Error('ui_worker_release_deployment_failed', { cause: error });
      }
      await verifyUpdatedLogArchive();
      if (!controlDatabase && workingLock.releaseUpdate?.controlOperationId) {
        throw new Error('control_database_required_for_release_rollout_completion');
      }
      if (controlDatabase) {
        await completeControlManagedReleaseRollout({
          controlDatabaseId: controlDatabase.id,
          environmentId: env,
          operationId: workingLock.releaseUpdate?.controlOperationId,
        });
        await finalizeDeferredInstalledControlReleaseRollout({
          controlDatabaseId: controlDatabase.id,
          environmentId: env,
          rollout: recoveredRollout.installedRolloutToFinalize,
        });
      }
      workingLock = withReleaseUpdateState(workingLock, {
        targetVersion: productVersion,
        phase: 'verified',
        manifestChecksum,
      });
      await saveLockFile(workingLock, lockPath);
    }

    // Display summary
    console.log(chalk.bold('\n━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━'));
    console.log(chalk.bold('  Update Summary'));
    console.log(chalk.bold('━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━━\n'));

    console.log(
      chalk.green(
        `  ✅ ${summary.successCount} API and ${uiComponentsToUpdate.length} UI worker(s) updated successfully!`
      )
    );

    console.log('');
  } finally {
    try {
      await deployConfigLock?.release();
    } finally {
      await operationLock.release();
    }
  }
}
