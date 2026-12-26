import { assertColdTokenShape } from './log-archive-secrets.js';

/** Archive tokens taken from the environment or a private key file, shape-checked, never echoed. */
const CHECKED_LOG_ARCHIVE_TOKENS: ReadonlySet<string> = new Set([
  'LOG_ARCHIVE_COLD_CATALOG_WRITE_TOKEN',
  'LOG_ARCHIVE_R2_SQL_READ_TOKEN',
  'LOG_ARCHIVE_COLD_R2_SQL_READ_TOKEN',
]);
import { assertLogArchiveColdLockMatches, logArchiveColdRuntimeVars } from './log-archive-cold.js';
import {
  assertLogArchiveImplemented,
  assertLogArchiveLockMatches,
  logArchiveRuntimeVars,
  implementedLogArchiveModes,
  LOG_ARCHIVE_PRODUCER_COMPONENTS,
  type LogArchiveMode,
} from './log-archive-config.js';
/**
 * Authrim Deployment Module
 *
 * Handles the deployment order, parallel execution, and retry logic
 * for Authrim Workers.
 */

import { type ExecaError } from 'execa';
import { execa } from './timed-execa.js';
import { createHash } from 'node:crypto';
import { join, resolve } from 'node:path';
import { existsSync, lstatSync, readFileSync, readdirSync } from 'node:fs';
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import {
  getWorkerName,
  getDeploymentOrder,
  CORE_WORKER_COMPONENTS,
  WORKER_COMPONENTS,
  WORKER_DEPLOYMENT_DEPENDENCIES,
  type WorkerComponent,
} from './naming.js';
import {
  assertDeployConfigLockProofOwned,
  loadLockFileAuto,
  type AuthrimLock,
  type DeployConfigLockProof,
  type WorkerEntry,
} from './lock.js';
import {
  saveUiEnv,
  copyUiEnvToPackage,
  cleanupPackageEnv,
  uiEnvExists,
  type UiEnvConfig,
} from './ui-env.js';
import { DISABLED_API_BACKEND_URL, type UiSourcePackage } from './ui-deployment.js';
import {
  EXTERNAL_IDP_CALLER_VAR,
  EXTERNAL_IDP_CALLER_VAR_VALUE,
  generateUiWorkersWranglerConfig,
  parseWranglerMigrationTags,
  parseWranglerToml,
  parseGeneratedLogArchiveCold,
  parseGeneratedLogArchiveMode,
  parseGeneratedLogArchiveVars,
} from './wrangler.js';
import { parseConfig } from './config.js';
import { ensureLogArchiveRootKeyring } from './log-archive-root-keyring.js';
import {
  createLogIcebergKeyResolver,
  parseLogIcebergRootKeyring,
} from '@authrim/ar-lib-core/services/log-iceberg-keys';
import { getEnvironmentPaths } from './paths.js';
import { LOG_ARCHIVE_SCHEMA_DIGEST } from './log-archive.js';
import { getPackageVersion } from './version.js';
import {
  EPHEMERAL_ENV_SECRET_NAMES,
  getMissingRequiredDeploySecrets,
  getSecretNamesForWorker,
  getLogArchiveSecretNamesForWorker,
  getSecretTargetWorkers,
  SECRET_KEY_FILES,
  SECRET_UPLOAD_PLAN,
  type SecretName,
} from './secrets.js';
import { claimsDigestKeyringFingerprint, readUnconfirmedClaimsDigestKeyring } from './keys.js';
import type { AdminUiBffWorkerSecrets } from './admin-machine-access.js';
import { lookupHmacKeyFingerprint } from './control-key-state.js';
import {
  SetupWorkerDeploymentLeaseCoordinator,
  type SetupWorkerDeploymentLease,
  type WorkerDeploymentLeaseReleaseResult,
} from './worker-deployment-lease.js';
import {
  createManagedWorkerDeployTicket,
  hasManagedWorkerDeployGuard,
} from './managed-worker-deploy.js';
import {
  BOOTSTRAP_WRANGLER_CONFIG_FILE,
  checkWranglerStatus,
  extractEnvironmentSectionFromToml,
} from './wrangler-sync.js';
import { resolveCfEntry } from './cf-cli.js';
import {
  CF_BUILD_OUTPUT_DIRECTORY,
  cfPrebuildInvocation,
  cfBootstrapConfigFile,
  cfWorkerCommandInvocation,
  readCfWorkerDeployDocument,
  removeCfBuildOutput,
  stageCfUiWorkerDeployFiles,
  resolveWorkerDeployTool,
  stageCfWorkerDeployFiles,
  type CfWorkerCommand,
  type WorkerDeployTool,
} from './cf-worker-deploy.js';
import { readPrivateFileSecurely, writePrivateFileAtomically } from './atomic-file.js';
import { assertVcCaFilesConsistent } from './vc-issuing-ca.js';
import { TOKEN_FAMILY_ID_MISMATCH, TOKEN_FAMILY_ID_VAR } from './token-family-id.js';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  beginPhase,
  beginWorkerTiming,
  formatDuration,
  setWorkerTimingResult,
} from './phase-timings.js';
import {
  prepareManagedWorkerScriptOwnership,
  type WorkerScriptOwnershipGuard,
} from './worker-script-ownership.js';
import {
  assertLocalDeploymentCapacity,
  isInsufficientLocalDiskSpaceError,
  MINIMUM_BUILD_FREE_BYTES,
  MINIMUM_WORKER_DEPLOY_FREE_BYTES,
  type ReadAvailableDiskBytes,
} from './local-deployment-capacity.js';
import {
  bulkUpdateWorkerSecrets,
  createWorkerDeployment,
  getWorkerVersionDetail,
  isWorkerApiRejection,
  hasExactR2BucketOwnership,
  listWorkerCronTriggers,
  listWorkerDeployments,
  listWorkerSecrets,
  readWorkerMigrationState,
  type WorkerApiCallOptions,
  WorkerApiOutcomeUnknownError,
  type WorkerMigrationState,
} from './cloudflare.js';

export {
  DEFAULT_SECRET_TARGET_WORKERS,
  getSecretNamesForWorker,
  getSecretTargetWorkers,
  SECRET_KEY_FILES,
  SECRET_UPLOAD_PLAN,
  type SecretName,
} from './secrets.js';

// Keep deploy-time optimization independent from wrangler.toml so local `wrangler dev`
// remains debuggable and stale generated configs cannot silently disable production minification.
const WORKER_BUNDLE_UPLOAD_ARGS = ['--minify', '--upload-source-maps'] as const;

// =============================================================================
// Validation Helpers
// =============================================================================

/**
 * Validate that a component is a valid WorkerComponent
 * Prevents path traversal attacks by ensuring component is from allowed list
 */
function isValidComponent(component: string): component is WorkerComponent {
  return WORKER_COMPONENTS.includes(component as WorkerComponent);
}

/**
 * Validate environment name to prevent injection
 */
function isValidEnv(env: string): boolean {
  return /^[a-z][a-z0-9-]*$/.test(env);
}

function sanitizeDeploymentErrorMessage(message: string): string {
  return message.replace(/\/[^\s:]+/g, '[path]').replace(/\\[^\s:]+/g, '[path]');
}

interface NodeVersion {
  major: number;
  minor: number;
  patch: number;
}

export interface NodeEngineMismatch {
  packageName: string;
  requirement: string;
}

function parseNodeVersion(value: string): NodeVersion | null {
  const match = String(value)
    .trim()
    .replace(/^v/u, '')
    .match(/^(\d+)(?:\.(\d+))?(?:\.(\d+))?/u);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2] ?? 0),
    patch: Number(match[3] ?? 0),
  };
}

function compareNodeVersions(left: NodeVersion, right: NodeVersion): number {
  if (left.major !== right.major) return left.major - right.major;
  if (left.minor !== right.minor) return left.minor - right.minor;
  return left.patch - right.patch;
}

function parseRangeVersion(value: string): NodeVersion | null {
  const match = value.match(/^(\d+|x|X|\*)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?/u);
  if (!match || /[xX*]/u.test(match[1])) return null;
  return {
    major: Number(match[1]),
    minor: match[2] && !/[xX*]/u.test(match[2]) ? Number(match[2]) : 0,
    patch: match[3] && !/[xX*]/u.test(match[3]) ? Number(match[3]) : 0,
  };
}

function satisfiesNodeComparator(version: NodeVersion, comparator: string): boolean {
  const normalized = comparator.trim();
  if (!normalized || normalized === '*' || normalized.toLowerCase() === 'x') return true;

  const operatorMatch = normalized.match(/^(\^|~|>=|<=|>|<|=)?\s*(.+)$/u);
  if (!operatorMatch) return false;
  const operator = operatorMatch[1] ?? '=';
  const versionSpec = operatorMatch[2];
  const target = parseRangeVersion(versionSpec);
  if (!target) {
    const wildcard = versionSpec.match(/^(\d+)(?:\.(\d+|x|X|\*))?(?:\.(\d+|x|X|\*))?$/u);
    if (!wildcard) return false;
    if (version.major !== Number(wildcard[1])) return false;
    if (!wildcard[2] || /[xX*]/u.test(wildcard[2])) return true;
    if (version.minor !== Number(wildcard[2])) return false;
    return !wildcard[3] || /[xX*]/u.test(wildcard[3]) || version.patch === Number(wildcard[3]);
  }

  const comparison = compareNodeVersions(version, target);
  if (operator === '=') return comparison === 0;
  if (operator === '>') return comparison > 0;
  if (operator === '>=') return comparison >= 0;
  if (operator === '<') return comparison < 0;
  if (operator === '<=') return comparison <= 0;

  if (operator === '~') {
    return comparison >= 0 && version.major === target.major && version.minor === target.minor;
  }

  const upperBound: NodeVersion =
    target.major > 0
      ? { major: target.major + 1, minor: 0, patch: 0 }
      : target.minor > 0
        ? { major: 0, minor: target.minor + 1, patch: 0 }
        : { major: 0, minor: 0, patch: target.patch + 1 };
  return comparison >= 0 && compareNodeVersions(version, upperBound) < 0;
}

/** Check the Node.js version against the common npm engines.node range syntax. */
export function nodeVersionSatisfiesEngine(version: string, range: string): boolean {
  const parsedVersion = parseNodeVersion(version);
  if (!parsedVersion || !range.trim()) return true;
  return range.split('||').some((alternative) =>
    alternative
      .trim()
      .split(/\s+/u)
      .filter(Boolean)
      .every((comparator) => satisfiesNodeComparator(parsedVersion, comparator))
  );
}

function readNodeEngineRequirement(packageJsonPath: string): {
  packageName: string;
  requirement: string;
} | null {
  try {
    const manifest = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      name?: unknown;
      engines?: { node?: unknown };
    };
    if (typeof manifest.name !== 'string' || typeof manifest.engines?.node !== 'string') {
      return null;
    }
    return { packageName: manifest.name, requirement: manifest.engines.node };
  } catch {
    return null;
  }
}

export function findNodeEngineMismatches(
  rootDir: string,
  components?: readonly string[],
  runtimeVersion = process.version
): NodeEngineMismatch[] {
  const packageJsonPaths = [join(rootDir, 'package.json')];
  const packagesDir = join(rootDir, 'packages');
  const packageNames = components?.length
    ? new Set(components.map((component) => `@authrim/${component}`))
    : null;

  if (existsSync(packagesDir)) {
    for (const entry of readdirSync(packagesDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const packageJsonPath = join(packagesDir, entry.name, 'package.json');
      if (!existsSync(packageJsonPath)) continue;
      const requirement = readNodeEngineRequirement(packageJsonPath);
      if (requirement && (!packageNames || packageNames.has(requirement.packageName))) {
        packageJsonPaths.push(packageJsonPath);
      }
    }
  }

  return packageJsonPaths
    .map((packageJsonPath) => readNodeEngineRequirement(packageJsonPath))
    .filter(
      (requirement): requirement is NodeEngineMismatch =>
        requirement !== null && !nodeVersionSatisfiesEngine(runtimeVersion, requirement.requirement)
    );
}

function formatNodeEngineMismatchError(
  runtimeVersion: string,
  mismatches: readonly NodeEngineMismatch[]
): string {
  const packageLines = mismatches
    .map(({ packageName, requirement }) => `  - ${packageName}: node ${requirement}`)
    .join('\n');
  return [
    `Node.js version check failed (running ${runtimeVersion}).`,
    'The following package requirements are not satisfied:',
    packageLines,
    'Install a compatible Node.js version and restart Setup before deploying.',
  ].join('\n');
}

// =============================================================================
// Types
// =============================================================================

export interface DeployOptions {
  /** Internal immutable dependency snapshot derived from generated configuration. */
  workerDeploymentDependencies?: Record<WorkerComponent, readonly WorkerComponent[]>;
  /** Internal per-worker secret validation context. */
  logArchiveComponents?: readonly WorkerComponent[];
  /** Internal: producers whose generated config carries the cold archive place. */
  logArchiveColdComponents?: readonly WorkerComponent[];
  env: string;
  rootDir: string;
  configFile?: string;
  dryRun?: boolean;
  maxRetries?: number;
  retryDelayMs?: number;
  maxRetryDelayMs?: number;
  /** @deprecated Fixed inter-deployment delays are intentionally ignored. */
  interDeploymentDelayMs?: number;
  /** Maximum number of simultaneous Cloudflare mutations. Clamped to 1..4. */
  concurrency?: number;
  /**
   * direct: wrangler deploy (required for a first deployment)
   * staged: upload all versions before promoting any of them
   * auto: staged only when every selected Worker is known to exist
   */
  deploymentStrategy?: 'auto' | 'direct' | 'staged';
  /** Worker entries already known to exist remotely, normally sourced from authrim.lock. */
  existingComponents?: readonly WorkerComponent[];
  /** Exact immutable Worker version IDs used to verify an existing deployment when inventory is empty. */
  expectedWorkerVersionIds?: Readonly<Record<string, string | undefined>>;
  /** Secret values keyed by Wrangler secret name. Only each Worker's allow-list is written. */
  secrets?: Readonly<Record<string, string>>;
  /** Explicit opt-in; never upload the writer credential to standalone Workers. */
  replicationWriter?: boolean;
  /**
   * The Lookup HMAC slots the runtime resolves with (Control's active slot and, during a rotation,
   * its previous slot), from the environment lock. Unknown: either slot satisfies a Worker.
   */
  lookupHmacSlots?: readonly LookupHmacSlot[];
  /**
   * Control's fingerprint of each Lookup HMAC slot in use: a distributed key value must match it,
   * so a stale or malformed local key file can never replace the Worker's working key.
   */
  lookupHmacFingerprints?: Partial<Record<LookupHmacSlot, string>>;
  /** Test/embedding hook: the secret names bound to a deployed Worker. */
  listWorkerSecretNames?: (component: WorkerComponent) => Promise<Set<string>>;
  /** Whether ar-control must receive scoped Cloudflare provisioning tokens. */
  automaticProvisioning?: boolean;
  /**
   * Keep a new or incompletely bootstrapped Control Worker on its bootstrap config until the caller
   * provisions its scoped credentials. This is only valid for an initial, direct, Control-only
   * deployment or its explicit retry.
   */
  deferInitialControlSmokeBindingRestore?: boolean;
  /** Optional non-secret CLI vars, scoped per Worker. */
  varsByComponent?: Partial<Record<WorkerComponent, Readonly<Record<string, string>>>>;
  onProgress?: (message: string) => void;
  onError?: (component: string, error: Error) => void;
  /** Test hook for deterministic retry behavior. */
  sleep?: (delayMs: number) => Promise<void>;
  /** Test hook for deterministic full-jitter retry behavior. */
  random?: () => number;
  /** Test/embedding hook for deterministic local capacity checks. */
  readAvailableDiskBytes?: ReadAvailableDiskBytes;
  /** Optional cancellation signal. Gradual rollouts use it to roll traffic back on interruption. */
  signal?: AbortSignal;
  /** Remove retired static bearer secrets after the replacement Worker code is live. */
  cleanupLegacyStaticSecrets?: boolean;
  /** Shared Control DB lease for mutations of Workers that already exist. */
  deploymentLease?: {
    controlDatabaseId: string;
    environmentId: string;
    actorId: string;
    /** Target account from environment config; avoids repeated Wrangler account discovery. */
    accountId?: string;
    required: boolean;
    /** Test/embedding hook; production setup constructs the Control DB coordinator. */
    coordinator?: WorkerDeploymentLeaseCoordinator;
  };
  /** Internal state shared by one deployment operation and its rollback/cleanup paths. */
  deploymentLeaseSession?: WorkerDeploymentLeaseSession;
  /** Refresh generated deployment artifacts before deployment contexts and Cloudflare baselines. */
  beforeWorkerMutations?: () => Promise<void>;
  /** Require the generated .authrim/<env> config to still match the package config at mutation time. */
  requireManagedArtifactVerification?: boolean;
  /** Opaque runtime proof returned by the currently held workspace deploy-config lock. */
  deployConfigLockProof?: DeployConfigLockProof;
  /** Exact immutable Worker script ownership established and durably checkpointed by Setup. */
  workerScriptOwnership?: WorkerScriptOwnershipGuard;
  /** Account pinned by the environment config for provider-side trigger verification. */
  cloudflareAccountId?: string;
  /** Test/embedding hook for deterministic provider-side Cron Trigger readback. */
  readWorkerCronTriggers?: (workerName: string, accountId?: string) => Promise<string[]>;
  /** Test/embedding hook for the deployed Worker's Durable Object migration tag. */
  readWorkerMigrationState?: (
    workerName: string,
    accountId?: string
  ) => Promise<WorkerMigrationState>;
}

export interface DeployResult {
  component: WorkerComponent;
  workerName: string;
  success: boolean;
  error?: string;
  deployedAt?: string;
  version?: string;
  /** Cloudflare Version ID; deliberately separate from the package semver in version. */
  cloudflareVersionId?: string;
  /** Cloudflare's immutable script identity, read back after the provider mutation. */
  cloudflareScriptTag?: string;
  /** The new code is live even though a post-traffic step (normally trigger sync) failed. */
  trafficCommitted?: boolean;
  duration?: number;
}

export interface DeploymentSummary {
  totalComponents: number;
  successCount: number;
  failedCount: number;
  results: DeployResult[];
  startedAt: string;
  completedAt: string;
  duration: number;
  /** Each Worker's own time in its steps (not waiting for others), when it was measured. */
  workerWorkMs?: Partial<Record<WorkerComponent, number>>;
}

async function ensureWorkerScriptOwnershipGuard(
  options: DeployOptions,
  targets: readonly { component: string; workerName: string }[]
): Promise<void> {
  if (options.dryRun || options.workerScriptOwnership) return;
  const lockState = await loadLockFileAuto(options.rootDir, options.env);
  if (!lockState.lock || !lockState.path) {
    throw new Error(`worker_script_ownership_lock_unavailable:${options.env}`);
  }
  const prepared = await prepareManagedWorkerScriptOwnership({
    lock: lockState.lock,
    lockPath: lockState.path,
    targets,
  });
  options.workerScriptOwnership = prepared.guard;
}

const LEGACY_STATIC_SECRET_CLEANUP_PLAN: Partial<Record<WorkerComponent, readonly string[]>> = {
  'ar-lib-core': ['KEY_MANAGER_SECRET', 'VERSION_MANAGER_SECRET'],
  'ar-auth': ['ADMIN_API_SECRET', 'KEY_MANAGER_SECRET'],
  'ar-token': ['ADMIN_API_SECRET', 'KEY_MANAGER_SECRET'],
  'ar-management': ['KEY_MANAGER_SECRET', 'VERSION_MANAGER_SECRET'],
};

interface LatchedDeployConfigLockRequirement {
  proof: DeployConfigLockProof;
  rootDir: string;
  env: string;
}

// Once a non-dry-run operation is identified as managed, latch the exact capability and scope.
// Later filesystem deletion or option mutation must not downgrade or swap its ownership proof.
const DEPLOY_CONFIG_LOCK_REQUIREMENTS = new WeakMap<
  DeployOptions,
  LatchedDeployConfigLockRequirement
>();

function requiresDeployConfigLockProof(options: DeployOptions): boolean {
  if (DEPLOY_CONFIG_LOCK_REQUIREMENTS.has(options)) return true;
  if (options.dryRun === true) return false;
  return (
    options.deployConfigLockProof !== undefined ||
    options.requireManagedArtifactVerification === true ||
    existsSync(join(options.rootDir, '.authrim', options.env))
  );
}

async function assertDeployConfigLockProof(options: DeployOptions): Promise<void> {
  if (!requiresDeployConfigLockProof(options)) return;
  const latched = DEPLOY_CONFIG_LOCK_REQUIREMENTS.get(options);
  if (latched) {
    if (
      options.deployConfigLockProof !== latched.proof ||
      resolve(options.rootDir) !== latched.rootDir ||
      options.env !== latched.env
    ) {
      throw new Error(`managed_worker_deploy_config_lock_proof_changed:${latched.env}`);
    }
    await assertDeployConfigLockProofOwned(latched.proof, {
      baseDir: latched.rootDir,
      env: latched.env,
    });
    return;
  }
  if (!options.deployConfigLockProof) {
    throw new Error(`managed_worker_deploy_config_lock_proof_required:${options.env}`);
  }
  const requirement = {
    proof: options.deployConfigLockProof,
    rootDir: resolve(options.rootDir),
    env: options.env,
  };
  await assertDeployConfigLockProofOwned(requirement.proof, {
    baseDir: requirement.rootDir,
    env: requirement.env,
  });
  DEPLOY_CONFIG_LOCK_REQUIREMENTS.set(options, requirement);
}

class DeployConfigLockProofLostAfterMutationError extends Error {
  constructor(cause: unknown) {
    super('managed_worker_deploy_config_lock_proof_lost_after_mutation', { cause });
    this.name = 'DeployConfigLockProofLostAfterMutationError';
  }
}

async function assertDeployConfigLockProofAfterMutation(options: DeployOptions): Promise<void> {
  try {
    await assertDeployConfigLockProof(options);
  } catch (error) {
    if (error instanceof DeployConfigLockProofLostAfterMutationError) throw error;
    throw new DeployConfigLockProofLostAfterMutationError(error);
  }
}

export interface LegacyStaticSecretCleanupFailure {
  component: WorkerComponent;
  error: string;
}

export interface LegacyStaticSecretCleanupResult {
  failures: LegacyStaticSecretCleanupFailure[];
  activeVersionIds: Partial<Record<WorkerComponent, string>>;
}

function parseWorkerSecretNames(parsed: unknown): Set<string> {
  if (!Array.isArray(parsed)) {
    throw new Error('Cloudflare secret list returned a non-array response');
  }

  return new Set(
    parsed
      .map((entry: unknown) =>
        typeof entry === 'object' && entry !== null && 'name' in entry
          ? (entry as { name?: unknown }).name
          : undefined
      )
      .filter((name): name is string => typeof name === 'string' && name.length > 0)
  );
}

export type LookupHmacSlot = 'A' | 'B';

const LOOKUP_HMAC_SECRET_NAME = /^LOOKUP_HMAC_KEY_SLOT_[AB]$/u;

/**
 * Secrets a Worker cannot serve its requests without, beyond the first-deploy baseline, by kind.
 * `lookup_hmac`: the Lookup HMAC key slots the runtime resolves account routes with (see
 * requiredWorkerSecretNames).
 */
/**
 * A kind of secret a Worker cannot serve without: the Lookup HMAC slots in use, or one fixed
 * secret by name.
 */
export type RequiredWorkerSecretKind = 'lookup_hmac' | { secret: SecretName };

export const REQUIRED_WORKER_SECRET_KINDS: Readonly<
  Partial<Record<WorkerComponent, readonly RequiredWorkerSecretKind[]>>
> = {
  // Device and CIBA approvals resolve the browser session's account through the lookup directory.
  'ar-async': ['lookup_hmac'],
  // The Check API's self contract: the token's account through the lookup directory, a pairwise
  // token's sealed reference (OBJECT_ENCRYPTION_ROOT_KEY) and the verification key fallback.
  'ar-policy': [
    'lookup_hmac',
    { secret: 'OBJECT_ENCRYPTION_ROOT_KEY' },
    { secret: 'PUBLIC_JWK_JSON' },
  ],
};

/**
 * The secret names a Worker requires. With the Control-published Lookup HMAC state known, those
 * are its active slot and, during a rotation, its previous slot. Without it (only before Control
 * exists, for a Worker deployed for the first time) either slot will do: the returned
 * alternatives are checked as "at least one".
 */
export function requiredWorkerSecretNames(
  component: WorkerComponent,
  lookupHmacSlots: readonly LookupHmacSlot[] | undefined,
  options: { logArchive?: boolean; logArchiveCold?: boolean; replicationWriter?: boolean } = {}
): { all: SecretName[]; anyOf: SecretName[][] } {
  const all: SecretName[] = [];
  if (options.replicationWriter) all.push('AUTHRIM_REPLICATION_WRITER_SECRET');
  const anyOf: SecretName[][] = [];
  for (const kind of REQUIRED_WORKER_SECRET_KINDS[component] ?? []) {
    if (typeof kind === 'object') {
      all.push(kind.secret);
    } else if (kind === 'lookup_hmac') {
      if (lookupHmacSlots && lookupHmacSlots.length > 0) {
        all.push(...lookupHmacSlots.map((slot) => `LOOKUP_HMAC_KEY_SLOT_${slot}` as SecretName));
      } else {
        anyOf.push(['LOOKUP_HMAC_KEY_SLOT_A', 'LOOKUP_HMAC_KEY_SLOT_B']);
      }
    }
  }
  if (options.logArchive)
    all.push(...getLogArchiveSecretNamesForWorker(component, { cold: options.logArchiveCold }));
  return { all: [...new Set(all)], anyOf };
}

export interface LookupHmacKeyStateSummary {
  activeSlot: LookupHmacSlot;
  activeFingerprint: string;
  previousSlot?: LookupHmacSlot;
  previousFingerprint?: string;
}

/** The Lookup HMAC slots in use per Control's published key state (active, then previous). */
export function lookupHmacSlotsFromKeyState(
  state: { activeSlot: LookupHmacSlot; previousSlot?: LookupHmacSlot } | undefined
): LookupHmacSlot[] | undefined {
  if (!state) return undefined;
  return state.previousSlot ? [state.activeSlot, state.previousSlot] : [state.activeSlot];
}

/** Deploy options for Control's Lookup HMAC key state: the slots in use and their fingerprints. */
export function lookupHmacDeployOptions(
  state: LookupHmacKeyStateSummary | undefined
): Pick<DeployOptions, 'lookupHmacSlots' | 'lookupHmacFingerprints'> {
  if (!state) return {};
  return {
    lookupHmacSlots: lookupHmacSlotsFromKeyState(state),
    lookupHmacFingerprints: {
      [state.activeSlot]: state.activeFingerprint,
      ...(state.previousSlot && state.previousFingerprint
        ? { [state.previousSlot]: state.previousFingerprint }
        : {}),
    },
  };
}

export interface MissingRequiredWorkerSecret {
  component: WorkerComponent;
  /** One name, or alternatives joined with `|` when any one of them would do. */
  secret: string;
}

/** The secret names bound to a deployed Worker (Cloudflare `…/secrets`). */
export async function listDeployedWorkerSecretNames(
  options: DeployOptions,
  component: WorkerComponent
): Promise<Set<string>> {
  const throttle = makeThrottle(options);
  const workerName = getWorkerName(options.env, component);
  const listed = await runWithAdaptiveRetry(
    `Listing secrets for ${workerName}`,
    options,
    throttle,
    () => callWorkerApi(options, (call) => listWorkerSecrets(workerName, call))
  );
  return parseWorkerSecretNames(listed);
}

/**
 * The required secrets that would be absent once these Workers deploy: neither distributed by
 * this deploy (an empty `secrets`, as with --skip-secrets, distributes nothing) nor already bound
 * to the deployed Worker. A Worker that does not exist yet can only receive them now.
 */
export async function findMissingRequiredWorkerSecrets(
  options: Pick<
    DeployOptions,
    | 'secrets'
    | 'existingComponents'
    | 'lookupHmacSlots'
    | 'logArchiveComponents'
    | 'logArchiveColdComponents'
    | 'replicationWriter'
  >,
  components: readonly WorkerComponent[],
  listSecretNames: (component: WorkerComponent) => Promise<Set<string>>
): Promise<MissingRequiredWorkerSecret[]> {
  const existing = new Set(options.existingComponents ?? []);
  const distributed = (name: string) => Boolean(options.secrets?.[name]?.trim());
  const missing: MissingRequiredWorkerSecret[] = [];
  for (const component of components) {
    const required = requiredWorkerSecretNames(component, options.lookupHmacSlots, {
      logArchive: options.logArchiveComponents?.includes(component),
      logArchiveCold: options.logArchiveColdComponents?.includes(component),
      replicationWriter: options.replicationWriter,
    });
    if (required.anyOf.length > 0 && existing.has(component)) {
      // An existing environment has Control's key state: deploying without it would accept a
      // slot the runtime does not use. Only an initial deployment may go by "either slot".
      missing.push({ component, secret: 'lookup_hmac_slots_unknown' });
      continue;
    }
    const all = required.all.filter((name) => !distributed(name));
    const anyOf = required.anyOf.filter((names) => !names.some(distributed));
    if (all.length === 0 && anyOf.length === 0) continue;
    const bound = existing.has(component) ? await listSecretNames(component) : new Set<string>();
    for (const name of all) {
      if (!bound.has(name)) missing.push({ component, secret: name });
    }
    for (const names of anyOf) {
      if (!names.some((name) => bound.has(name))) {
        missing.push({ component, secret: names.join('|') });
      }
    }
  }
  return missing;
}

/** Refuse a deploy that would activate a Worker without a secret it requires. */
/**
 * Refuse distributed secret values that would break a Worker: a blank value, or a Lookup HMAC key
 * whose fingerprint differs from the one Control published for that slot.
 */
export function assertDistributedSecretValues(
  options: Pick<DeployOptions, 'secrets' | 'lookupHmacFingerprints' | 'replicationWriter'> &
    Partial<Pick<DeployOptions, 'rootDir' | 'env' | 'configFile'>>,
  components: readonly WorkerComponent[]
): void {
  const names = new Set(
    components.flatMap((component) =>
      getSecretNamesForWorker(component, {
        logArchive: Boolean(generatedWorkerLogArchiveMode(component, options)),
        logArchiveCold: generatedWorkerLogArchiveCold(component, options),
        replicationWriter: options.replicationWriter,
      })
    )
  );
  for (const name of names) {
    const value = options.secrets?.[name];
    if (value === undefined) continue;
    if (!value.trim()) {
      throw new Error(`deploy_secret_value_blank:${name}`);
    }
    if (name === 'LOG_ARCHIVE_ROOT_KEYRING') {
      const ring = parseLogIcebergRootKeyring(value);
      if (options.rootDir && options.env) {
        for (const component of components) {
          if (!LOG_ARCHIVE_PRODUCER_COMPONENTS.includes(component)) continue;
          const path = resolve(
            options.rootDir,
            'packages',
            component,
            options.configFile ?? 'wrangler.toml'
          );
          if (!existsSync(path)) continue;
          const vars = parseGeneratedLogArchiveVars(readFileSync(path, 'utf8'), options.env);
          if (vars.OBJECT_ENCRYPTION_KEY_VERSION !== String(ring.current_version))
            throw new Error('log_archive_generated_key_version_mismatch');
        }
      }
      const root = options.secrets?.OBJECT_ENCRYPTION_ROOT_KEY;
      const hmac = options.secrets?.LOG_ARCHIVE_CONTENT_HMAC_KEY;
      if (root !== undefined && ring.roots[String(ring.current_version)] !== root.toLowerCase())
        throw new Error('log_iceberg_current_root_key_mismatch');
      if (root !== undefined && hmac !== undefined)
        createLogIcebergKeyResolver({
          LOG_ARCHIVE_ROOT_KEYRING: value,
          OBJECT_ENCRYPTION_ROOT_KEY: root,
          OBJECT_ENCRYPTION_KEY_VERSION: String(ring.current_version),
          LOG_ARCHIVE_CONTENT_HMAC_KEY: hmac,
        });
    }
    if (name === 'AUTHRIM_REPLICATION_WRITER_SECRET' && !/^[a-f0-9]{64}$/u.test(value)) {
      throw new Error('deploy_secret_value_invalid:AUTHRIM_REPLICATION_WRITER_SECRET');
    }
    const slot = /^LOOKUP_HMAC_KEY_SLOT_([AB])$/u.exec(name)?.[1] as LookupHmacSlot | undefined;
    const expected = slot ? options.lookupHmacFingerprints?.[slot] : undefined;
    if (expected) {
      try {
        lookupHmacKeyFingerprint(value); // a well-formed key (this check ignores outer whitespace)
      } catch {
        throw new Error(`deploy_secret_value_invalid:${name}`);
      }
      // The runtime hashes the secret exactly as the Worker holds it, so the value distributed
      // is what must match Control's fingerprint: hash it byte for byte, not trimmed.
      if (createHash('sha256').update(value).digest('hex') !== expected) {
        throw new Error(`deploy_secret_value_mismatch:${name}`);
      }
    }
  }
}

async function assertLogArchiveDeploymentState(
  options: DeployOptions,
  components: readonly WorkerComponent[]
): Promise<void> {
  // Missing package configs are rejected by deployment-context validation before any deploy.
  const producers = components.filter(
    (component) =>
      LOG_ARCHIVE_PRODUCER_COMPONENTS.includes(component) &&
      existsSync(
        resolve(options.rootDir, 'packages', component, options.configFile ?? 'wrangler.toml')
      )
  );
  if (producers.length === 0) return;
  // Validate the generated mode before reading local evidence, including single-worker deploys.
  for (const component of producers) generatedWorkerLogArchiveMode(component, options);
  const config = parseConfig(
    JSON.parse(
      await readFile(
        getEnvironmentPaths({ baseDir: options.rootDir, env: options.env }).config,
        'utf8'
      )
    )
  );
  if (config.environment.prefix !== options.env)
    throw new Error('deployment_config_environment_mismatch');
  const archive = config.logging?.archive;
  assertLogArchiveImplemented(archive);
  const { lock } = await loadLockFileAuto(options.rootDir, options.env);
  const locked = lock?.logArchive;
  assertLogArchiveLockMatches(archive!, locked, config.cloudflare.accountId);
  const bucket = lock?.r2?.LOG_ARCHIVE;
  if (!bucket || bucket.name !== locked.bucketName || !hasExactR2BucketOwnership(bucket))
    throw new Error('log_archive_bucket_ownership_incomplete');
  if (locked.schemaDigest !== LOG_ARCHIVE_SCHEMA_DIGEST)
    throw new Error('log_archive_schema_digest_mismatch');
  const coldLock = lock?.logArchiveCold;
  if (coldLock) {
    // The cold place needs the same proof as the hot one: lock, R2 ownership and generated vars.
    assertLogArchiveColdLockMatches(archive!, coldLock, config.cloudflare.accountId);
    const coldBucket = lock?.r2?.LOG_ARCHIVE_COLD;
    if (
      !coldBucket ||
      coldBucket.name !== coldLock.bucketName ||
      !hasExactR2BucketOwnership(coldBucket)
    )
      throw new Error('log_archive_cold_bucket_ownership_incomplete');
  }
  const expected = logArchiveRuntimeVars(archive!, locked);
  for (const component of producers) {
    const content = await readFile(
      resolve(options.rootDir, 'packages', component, options.configFile ?? 'wrangler.toml'),
      'utf8'
    );
    const vars = parseGeneratedLogArchiveVars(content, options.env);
    if (Object.entries(expected).some(([name, value]) => vars[name] !== value))
      throw new Error('log_archive_generated_identity_mismatch');
    // Both directions: a generated cold place with no cold lock is stale and must not get a
    // secret (the secret list follows the generated config), and a lock must reach its worker.
    if (!coldLock && vars.AUTHRIM_LOG_ARCHIVE_COLD_BUCKET !== undefined)
      throw new Error('log_archive_cold_generated_without_lock');
    // A stored binding is access to a bucket: only the management worker of a proven cold lock
    // may hold one, and only to the locked bucket.
    const storedColdBinding = parseWranglerToml(content, options.env).r2.LOG_ARCHIVE_COLD;
    if (
      storedColdBinding !== undefined &&
      !(coldLock && component === 'ar-management' && storedColdBinding === coldLock.bucketName)
    )
      throw new Error('log_archive_cold_binding_mismatch');
    if (component === 'ar-management' && coldLock) {
      const coldExpected = logArchiveColdRuntimeVars(archive!, coldLock, locked.accountId);
      if (Object.entries(coldExpected).some(([name, value]) => vars[name] !== value))
        throw new Error('log_archive_cold_generated_identity_mismatch');
      // The binding is what the Worker really uses: it must name the locked cold bucket.
      if (storedColdBinding !== coldLock.bucketName)
        throw new Error('log_archive_cold_binding_mismatch');
    }
  }
}

const CLAIMS_DIGEST_KEYRING_SECRET: SecretName = 'VC_CLAIMS_DIGEST_HMAC_KEYRING';

/**
 * The Workers among `components` that already hold the claims-digest keyring secret. Only asked
 * when setup made the local keyring file new in this run: distributing it would replace the
 * deployed keyring, and every digest made under the old one would read "claims changed".
 */
export async function findClaimsDigestKeyringHolders(
  options: Pick<DeployOptions, 'existingComponents'>,
  listSecretNames: (component: WorkerComponent) => Promise<Set<string>>
): Promise<WorkerComponent[]> {
  const existing = new Set(options.existingComponents ?? []);
  const holders: WorkerComponent[] = [];
  // Every existing Worker of the environment that takes the secret, not only those deployed now.
  for (const component of Object.keys(SECRET_UPLOAD_PLAN) as WorkerComponent[]) {
    if (!existing.has(component)) continue;
    if (!SECRET_UPLOAD_PLAN[component]?.includes(CLAIMS_DIGEST_KEYRING_SECRET)) continue;
    if ((await listSecretNames(component)).has(CLAIMS_DIGEST_KEYRING_SECRET)) {
      holders.push(component);
    }
  }
  return holders;
}

/**
 * Unconfirmed claims-digest keyring markers (see keys.ts) of the keyring files loaded by
 * `loadDeploySecretsFromKeys`, by the fingerprint of the keyring value that was loaded. Keyed by
 * the value, so a marker is only ever applied to the keyring it was written for: another
 * environment's deploy (a different value) never meets it. The marker itself lives on disk.
 */
const unconfirmedClaimsDigestKeyrings = new Map<string, string>();

/**
 * Stops a deploy that would replace a deployed claims-digest keyring with one setup generated
 * and has not yet seen confirmed (the local file was missing: another machine, a clean keys
 * directory). A keyring file is never deleted: restore the environment's original keys directory
 * and deploy again. The marker is cleared only once an existing Worker is known not to hold the
 * secret, i.e. this deploy is the first distribution.
 */
async function assertClaimsDigestKeyringNotRegenerated(
  options: DeployOptions,
  list: (component: WorkerComponent) => Promise<Set<string>>
): Promise<void> {
  const distributed = options.secrets?.[CLAIMS_DIGEST_KEYRING_SECRET];
  // Nothing replaced when this deploy does not distribute the keyring (--skip-secrets).
  if (!distributed?.trim()) return;
  const fingerprint = claimsDigestKeyringFingerprint(distributed);
  const markerPath = unconfirmedClaimsDigestKeyrings.get(fingerprint);
  if (markerPath === undefined) return;
  // The marker may be gone since it was loaded (confirmed by hand, or by another deploy).
  if (!existsSync(markerPath)) {
    unconfirmedClaimsDigestKeyrings.delete(fingerprint);
    return;
  }
  // Which Workers exist must be known, or "none holds it" cannot be told from "not asked".
  if (options.existingComponents === undefined && !options.dryRun)
    throw new Error('vc_claims_digest_keyring_worker_inventory_required');
  const holders = await findClaimsDigestKeyringHolders(options, list);
  if (holders.length === 0) {
    // No Worker holds one: the generated file is the first, and this deploy distributes it.
    await rm(markerPath, { force: true });
    unconfirmedClaimsDigestKeyrings.delete(fingerprint);
    return;
  }
  for (const component of holders) {
    options.onProgress?.(
      `  ✗ ${getWorkerName(options.env, component)} already holds ${CLAIMS_DIGEST_KEYRING_SECRET}, but the local keyring file was generated by setup and has not been confirmed`
    );
  }
  options.onProgress?.(
    `  Restore the environment's original keys directory (vc_claims_digest_hmac_keyring.json) and deploy again; a new keyring would make every issued end-user credential read as changed. Nothing was deployed and no file was removed. To replace the deployed keyring on purpose, delete ${markerPath} and deploy again.`
  );
  throw new Error(`vc_claims_digest_keyring_regenerated:${holders.join(',')}`);
}

export async function assertRequiredWorkerSecrets(
  options: DeployOptions,
  components: readonly WorkerComponent[]
): Promise<void> {
  await assertLogArchiveDeploymentState(options, components);
  assertDistributedSecretValues(options, components);
  await assertClaimsDigestKeyringNotRegenerated(
    options,
    options.listWorkerSecretNames ??
      ((component: WorkerComponent) => listDeployedWorkerSecretNames(options, component))
  );
  const list =
    options.listWorkerSecretNames ??
    ((component: WorkerComponent) => listDeployedWorkerSecretNames(options, component));
  const logArchiveComponents = components.filter((component) =>
    Boolean(generatedWorkerLogArchiveMode(component, options))
  );
  if (
    logArchiveComponents.length > 0 &&
    options.existingComponents === undefined &&
    !options.dryRun
  )
    throw new Error('log_archive_verified_worker_inventory_required');
  const missing = await findMissingRequiredWorkerSecrets(
    {
      ...options,
      logArchiveComponents,
      logArchiveColdComponents: components.filter((component) =>
        generatedWorkerLogArchiveCold(component, options)
      ),
    },
    components,
    list
  );
  if (missing.length === 0) return;
  for (const { component, secret } of missing) {
    options.onProgress?.(
      `  ✗ ${getWorkerName(options.env, component)} requires ${secret}, which this deploy does not distribute and the Worker does not hold`
    );
  }
  options.onProgress?.(
    "  Provide the environment's keys directory (or bind the secrets with wrangler) and deploy again. Nothing was deployed."
  );
  throw new Error(
    `required_worker_secrets_missing:${missing
      .map(({ component, secret }) => `${component}.${secret}`)
      .join(',')}`
  );
}

/** Delete retired static bearer bindings only after their replacement Worker deployed successfully. */
async function cleanupLegacyStaticSecretsWithoutLease(
  options: DeployOptions,
  components: readonly WorkerComponent[]
): Promise<LegacyStaticSecretCleanupResult> {
  const failures: LegacyStaticSecretCleanupFailure[] = [];
  const activeVersionIds: Partial<Record<WorkerComponent, string>> = {};
  const throttle = makeThrottle(options);
  const completedComponents = new Set(components);

  await runBoundedPool(components, throttle, async (component) => {
    const retiredNames = LEGACY_STATIC_SECRET_CLEANUP_PLAN[component];
    if (!retiredNames || retiredNames.length === 0) {
      return;
    }

    // KeyManager and VersionManager are shared providers. Keep their compatibility
    // secrets during a partial rollout so an older caller can continue serving traffic.
    if (
      component === 'ar-lib-core' &&
      !['ar-auth', 'ar-token', 'ar-management'].every((caller) =>
        completedComponents.has(caller as WorkerComponent)
      )
    ) {
      options.onProgress?.(
        '  ↷ Deferred ar-lib-core legacy secret cleanup until all former callers are deployed'
      );
      return;
    }

    const packageDir = join(options.rootDir, 'packages', component);
    if (!existsSync(packageDir)) {
      return;
    }

    try {
      const workerName = getWorkerName(options.env, component);
      const listed = await runWithAdaptiveRetry(
        `Listing retired secrets for ${workerName}`,
        options,
        throttle,
        () => callWorkerApi(options, (call) => listWorkerSecrets(workerName, call))
      );
      const existingNames = parseWorkerSecretNames(listed);
      const namesToDelete = retiredNames.filter((name) => existingNames.has(name));
      const context = await getWorkerDeploymentContext(component, options);
      if (isDeployResult(context)) {
        throw new Error(context.error || 'Failed to resolve Worker deployment context');
      }

      if (namesToDelete.length === 0) {
        // A prior secret-bulk response may have been lost after Cloudflare committed it. On the
        // next operation, held under a fresh exact deploy-config capability, reconcile the current
        // active version even though there is no remaining secret name to delete.
        const snapshot = await readWorkerTrafficSnapshot(context, options, throttle);
        if (snapshot.specs.length !== 1 || !snapshot.specs[0].endsWith('@100%')) {
          throw new Error(
            `Legacy secret cleanup reconciliation did not find one active version: ${snapshot.specs.join(', ')}`
          );
        }
        activeVersionIds[component] = snapshot.specs[0].split('@')[0];
        return;
      }

      // A delete whose outcome is unknown may have committed: list the secrets before the error
      // reaches the deploy retry, and stop when none of these names remain.
      await runWithAdaptiveRetry(
        `Deleting retired secrets from ${workerName}`,
        options,
        throttle,
        () =>
          runAuthorizedWorkerMutation(context, options, throttle, async () => {
            try {
              await callWorkerApi(options, (call) =>
                bulkUpdateWorkerSecrets(
                  workerName,
                  Object.fromEntries(namesToDelete.map((name) => [name, null])),
                  call
                )
              );
            } catch (error) {
              if (!(error instanceof WorkerApiOutcomeUnknownError)) throw error;
              const deleted = await confirmWorkerMutationAfterUnknownOutcome(options, async () => {
                const remaining = parseWorkerSecretNames(
                  await callWorkerApi(options, (call) => listWorkerSecrets(workerName, call))
                );
                return !namesToDelete.some((name) => remaining.has(name));
              });
              if (!deleted) throw error;
            }
          })
      );
      for (const secretName of namesToDelete) {
        options.onProgress?.(`  ✓ Removed retired ${secretName} from ${workerName}`);
      }

      // A bulk secret update creates and immediately deploys a new Worker version.
      // Report that final active version instead of the pre-cleanup code version.
      const snapshot = await readWorkerTrafficSnapshot(context, options, throttle);
      if (snapshot.specs.length !== 1 || !snapshot.specs[0].endsWith('@100%')) {
        throw new Error(
          `Legacy secret cleanup did not finish on one active version: ${snapshot.specs.join(', ')}`
        );
      }
      activeVersionIds[component] = snapshot.specs[0].split('@')[0];
    } catch (error) {
      failures.push({ component, error: sanitizeDeploymentErrorMessage(getErrorText(error)) });
    }
  });

  return { failures, activeVersionIds };
}

export async function cleanupLegacyStaticSecrets(
  options: DeployOptions,
  components: readonly WorkerComponent[]
): Promise<LegacyStaticSecretCleanupResult> {
  await assertDeployConfigLockProof(options);
  if (options.deploymentLeaseSession || options.dryRun || !options.deploymentLease) {
    return cleanupLegacyStaticSecretsWithoutLease(options, components);
  }
  const contexts = new Map<WorkerComponent, WorkerDeploymentContext>();
  for (const component of components) {
    const context = await getWorkerDeploymentContext(component, options);
    if (!isDeployResult(context)) contexts.set(component, context);
  }
  const throttle = makeThrottle(options);
  const session = await createWorkerDeploymentLeaseSession(options, components, contexts, throttle);
  if (!session) return cleanupLegacyStaticSecretsWithoutLease(options, components);
  options.deploymentLeaseSession = session;
  let success = false;
  try {
    const result = await cleanupLegacyStaticSecretsWithoutLease(options, components);
    success = result.failures.length === 0;
    return result;
  } finally {
    options.deploymentLeaseSession = undefined;
    await closeWorkerDeploymentLeaseSession(session, success);
  }
}

export interface DeploymentCompletionState {
  workerFailedCount: number;
  migrationsSuccess: boolean;
  initialTenantSuccess: boolean;
  initialNotificationProviderSuccess: boolean;
  initialAdminRolesSuccess: boolean;
  setupMachineAccessSuccess: boolean;
  setupMachineAccessCleanupSuccess: boolean;
  adminUiBffMachineAccessSuccess: boolean;
  defaultCanonicalCatalogSeedSuccess: boolean;
  runtimeProfileSeedSuccess: boolean;
  uiWorkersSuccess: boolean;
}

export interface BuildOptions {
  rootDir: string;
  components?: WorkerComponent[];
  onProgress?: (message: string) => void;
  /** Test/embedding hook for deterministic local capacity checks. */
  readAvailableDiskBytes?: ReadAvailableDiskBytes;
}

export interface BuildResult {
  success: boolean;
  error?: string;
  errorCode?: 'insufficient_local_disk_space';
}

export const DEFAULT_INTER_DEPLOY_DELAY_MS = 0;
export const DEFAULT_DEPLOY_CONCURRENCY = 2;

export function hasBlockingDeploymentFailures(state: DeploymentCompletionState): boolean {
  return (
    state.workerFailedCount > 0 ||
    !state.migrationsSuccess ||
    !state.initialTenantSuccess ||
    !state.initialNotificationProviderSuccess ||
    !state.initialAdminRolesSuccess ||
    !state.setupMachineAccessSuccess ||
    !state.setupMachineAccessCleanupSuccess ||
    !state.adminUiBffMachineAccessSuccess ||
    !state.defaultCanonicalCatalogSeedSuccess ||
    !state.runtimeProfileSeedSuccess ||
    !state.uiWorkersSuccess
  );
}

const UI_BUILD_ENV_KEYS = [
  'PUBLIC_API_BASE_URL',
  'PUBLIC_API_PROXY_BACKEND_URL',
  'PUBLIC_AUTHRIM_ISSUER',
  'PUBLIC_LOGIN_UI_CLIENT_ID',
  'API_BACKEND_URL',
] as const;

/**
 * Prepare build-time env for UI Workers.
 * When a package-local .env exists, strip conflicting PUBLIC_* variables from
 * the parent process so Vite uses the generated file instead of leaked shell/CI values.
 */
export function buildUiWorkerBuildEnv(
  baseEnv: NodeJS.ProcessEnv,
  options: {
    apiBaseUrl?: string;
    preferPackageEnv: boolean;
  }
): NodeJS.ProcessEnv {
  const env = { ...baseEnv };

  for (const key of UI_BUILD_ENV_KEYS) {
    delete env[key];
  }

  if (!options.preferPackageEnv && options.apiBaseUrl) {
    env.PUBLIC_API_BASE_URL = options.apiBaseUrl;
  }

  return env;
}

// =============================================================================
// Build Helper
// =============================================================================

/**
 * Build API packages with proper dependency handling
 *
 * This function:
 * 1. Checks if node_modules exists, runs pnpm install if missing
 * 2. Clears turbo cache for fresh builds
 * 3. Uses pnpm exec turbo (works even if turbo isn't globally installed)
 */
export async function buildApiPackages(options: BuildOptions): Promise<BuildResult> {
  const { rootDir, components, onProgress } = options;

  try {
    onProgress?.('Checking Node.js version requirements...');
    const nodeEngineMismatches = findNodeEngineMismatches(rootDir, components);
    if (nodeEngineMismatches.length > 0) {
      const error = formatNodeEngineMismatchError(process.version, nodeEngineMismatches);
      onProgress?.(`❌ ${error}`);
      return { success: false, error };
    }

    // Clear turbo cache to ensure fresh builds
    onProgress?.('Clearing build cache...');
    await execa('rm', ['-rf', '.turbo', 'node_modules/.cache'], {
      cwd: rootDir,
      reject: false, // Don't fail if directories don't exist
    });

    onProgress?.('Checking local disk space before package build...');
    await assertLocalDeploymentCapacity({
      rootDir,
      phase: 'package build',
      minimumFreeBytes: MINIMUM_BUILD_FREE_BYTES,
      readAvailableBytes: options.readAvailableDiskBytes,
    });

    // Check if node_modules exists only after the capacity preflight. Dependency installation can
    // consume substantially more space than a normal incremental build.
    const nodeModulesPath = join(rootDir, 'node_modules');
    if (!existsSync(nodeModulesPath)) {
      onProgress?.('Installing dependencies (node_modules not found)...');
      await execa('pnpm', ['install'], {
        cwd: rootDir,
        stdio: 'pipe',
      });
      onProgress?.('Dependencies installed');
      onProgress?.('Rechecking local disk space after dependency installation...');
      await assertLocalDeploymentCapacity({
        rootDir,
        phase: 'package build',
        minimumFreeBytes: MINIMUM_BUILD_FREE_BYTES,
        readAvailableBytes: options.readAvailableDiskBytes,
      });
    }

    const filters =
      components && components.length > 0
        ? components.map((component) => `--filter=@authrim/${component}`)
        : ['--filter=!@authrim/ui-*', '--filter=!@authrim/setup'];

    // Use pnpm exec turbo instead of relying on global turbo.
    onProgress?.(
      components && components.length > 0
        ? `Building ${components.join(', ')}...`
        : 'Building packages...'
    );
    await execa('pnpm', ['exec', 'turbo', 'run', 'build', ...filters], {
      cwd: rootDir,
      stdio: 'pipe',
    });

    onProgress?.('Checking local disk space before Worker deployment...');
    await assertLocalDeploymentCapacity({
      rootDir,
      phase: 'Worker deployment',
      minimumFreeBytes: MINIMUM_WORKER_DEPLOY_FREE_BYTES,
      readAvailableBytes: options.readAvailableDiskBytes,
    });

    return { success: true };
  } catch (error) {
    const errorMsg = error instanceof Error ? error.message : String(error);
    return {
      success: false,
      error: errorMsg,
      ...(isInsufficientLocalDiskSpaceError(error)
        ? { errorCode: 'insufficient_local_disk_space' as const }
        : {}),
    };
  }
}

// =============================================================================
// Deployment Order
// =============================================================================

/**
 * Get deployment levels - components that can be deployed in parallel
 */
export function getDeploymentLevels(enabledComponents?: WorkerComponent[]): WorkerComponent[][] {
  // Convert array to Set for getDeploymentOrder
  const componentSet = enabledComponents
    ? new Set<WorkerComponent>(enabledComponents)
    : new Set<WorkerComponent>(CORE_WORKER_COMPONENTS);

  // getDeploymentOrder already returns components grouped by level
  return getDeploymentOrder(componentSet);
}

// =============================================================================
// Deployment Runtime
// =============================================================================

interface DeploymentThrottle {
  configuredConcurrency: number;
  currentConcurrency: number;
  blockedUntil: number;
  transientFailures: number;
}

/**
 * Each Worker's own time in one `deployAll`: the time while at least one of its own steps
 * (upload, deploy, trigger, traffic read or change, authorisation) was running, whichever
 * Worker's turn ran it, so neither waiting for others nor nested steps count twice.
 */
interface WorkerWorkClock {
  totals: Map<WorkerComponent, number>;
  running: Map<WorkerComponent, { depth: number; since: number }>;
}

const workerWorkClock = new AsyncLocalStorage<WorkerWorkClock>();

/** A Worker step, counted in the Worker's own time when a `deployAll` is timing. */
function workerStep<A extends [WorkerDeploymentContext, ...unknown[]], R>(
  step: (...args: A) => Promise<R>
): (...args: A) => Promise<R> {
  return async (...args: A) => {
    const clock = workerWorkClock.getStore();
    if (!clock) return step(...args);
    const component = args[0].component;
    const entry = clock.running.get(component) ?? { depth: 0, since: 0 };
    if (entry.depth === 0) entry.since = performance.now();
    entry.depth++;
    clock.running.set(component, entry);
    // The command's report counts the step too, up to its end or to when the command stops.
    const reported = beginWorkerTiming(component);
    try {
      return await step(...args);
    } finally {
      reported.end();
      entry.depth--;
      if (entry.depth === 0) {
        clock.running.delete(component);
        clock.totals.set(
          component,
          (clock.totals.get(component) ?? 0) + (performance.now() - entry.since)
        );
      }
    }
  };
}

interface WorkerDeploymentContext {
  component: WorkerComponent;
  workerName: string;
  packageDir: string;
  packageVersion?: string;
  requiresDirectDeployment: boolean;
  startedAt: number;
}

interface TemporarySecretFile {
  path: string;
  cleanup: () => Promise<void>;
}

type RetryKind = 'rate-limit' | 'transient' | 'fatal';

class NonRetryableDeploymentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NonRetryableDeploymentError';
  }
}

const DEPLOYMENT_PRIORITY: readonly WorkerComponent[] = [
  'ar-lib-core',
  'ar-control',
  'ar-plugin-runner',
  'ar-bridge',
  'ar-auth',
  'ar-management',
  'ar-discovery',
  'ar-token',
  'ar-agent-access',
  'ar-userinfo',
  'ar-async',
  'ar-policy',
  'ar-saml',
  'ar-vc',
  'ar-router',
];

const AUTH_BOOTSTRAP_CONFIG_FILE = BOOTSTRAP_WRANGLER_CONFIG_FILE;
const CONTROL_SMOKE_TARGET_COMPONENTS = [
  'ar-lib-core',
  'ar-auth',
  'ar-token',
  'ar-userinfo',
  'ar-management',
  'ar-agent-access',
  'ar-async',
  'ar-policy',
  'ar-saml',
  'ar-bridge',
  'ar-vc',
  'ar-plugin-runner',
] as const satisfies readonly WorkerComponent[];

function initialControlBootstrapConfig(
  options: DeployOptions,
  components: readonly WorkerComponent[],
  strategy: 'direct' | 'staged'
): string | undefined {
  const existing = new Set(options.existingComponents ?? []);
  if (
    strategy !== 'direct' ||
    !components.includes('ar-control') ||
    options.existingComponents === undefined ||
    CONTROL_SMOKE_TARGET_COMPONENTS.every((component) => existing.has(component))
  ) {
    return undefined;
  }
  const fullConfigPath = join(options.rootDir, 'packages', 'ar-control', 'wrangler.toml');
  if (
    !existsSync(fullConfigPath) ||
    !readFileSync(fullConfigPath, 'utf-8').includes('binding = "SMOKE_AR_')
  ) {
    return undefined;
  }
  const path = join(options.rootDir, 'packages', 'ar-control', AUTH_BOOTSTRAP_CONFIG_FILE);
  if (!options.dryRun && !existsSync(path)) {
    throw new Error('initial_control_bootstrap_config_missing');
  }
  return path;
}

function initialAuthBootstrapConfig(
  options: DeployOptions,
  components: readonly WorkerComponent[],
  strategy: 'direct' | 'staged'
): string | undefined {
  if (
    strategy !== 'direct' ||
    !components.includes('ar-auth') ||
    !components.includes('ar-management') ||
    options.existingComponents?.includes('ar-management')
  ) {
    return undefined;
  }
  const fullConfigPath = options.configFile
    ? options.configFile
    : join(options.rootDir, 'packages', 'ar-auth', 'wrangler.toml');
  if (
    !existsSync(fullConfigPath) ||
    !readFileSync(fullConfigPath, 'utf-8').includes('binding = "ACCOUNT_PROVISIONER"')
  ) {
    return undefined;
  }
  const path = join(options.rootDir, 'packages', 'ar-auth', AUTH_BOOTSTRAP_CONFIG_FILE);
  if (!options.dryRun && !existsSync(path)) {
    throw new Error('initial_auth_bootstrap_config_missing');
  }
  return path;
}

function initialBridgeBootstrapConfig(
  options: DeployOptions,
  components: readonly WorkerComponent[],
  strategy: 'direct' | 'staged'
): string | undefined {
  if (
    strategy !== 'direct' ||
    !components.includes('ar-bridge') ||
    !components.includes('ar-management') ||
    options.existingComponents?.includes('ar-management')
  ) {
    return undefined;
  }
  const fullConfigPath = options.configFile
    ? options.configFile
    : join(options.rootDir, 'packages', 'ar-bridge', 'wrangler.toml');
  if (
    !existsSync(fullConfigPath) ||
    !readFileSync(fullConfigPath, 'utf-8').includes('binding = "EXTERNAL_IDP_ACCOUNT_PROVISIONER"')
  ) {
    return undefined;
  }
  const path = join(options.rootDir, 'packages', 'ar-bridge', AUTH_BOOTSTRAP_CONFIG_FILE);
  if (!options.dryRun && !existsSync(path)) {
    throw new Error('initial_bridge_bootstrap_config_missing');
  }
  return path;
}

function initialVcBootstrapConfig(
  options: DeployOptions,
  components: readonly WorkerComponent[],
  strategy: 'direct' | 'staged'
): string | undefined {
  if (!components.includes('ar-vc') || options.existingComponents?.includes('ar-management')) {
    return undefined;
  }
  const fullConfigPath = options.configFile
    ? options.configFile
    : join(options.rootDir, 'packages', 'ar-vc', 'wrangler.toml');
  if (
    !existsSync(fullConfigPath) ||
    !readFileSync(fullConfigPath, 'utf-8').includes('binding = "ADMIN_CREDENTIAL_ELIGIBILITY"')
  ) {
    return undefined;
  }
  // The full VC config binds Management, which Cloudflare requires to exist at upload time.
  // A VC-only deploy without Management (known to be absent) would be rejected; say why up front.
  if (!components.includes('ar-management')) {
    if (options.existingComponents !== undefined) {
      throw new Error('vc_deploy_requires_management');
    }
    return undefined;
  }
  if (strategy !== 'direct') {
    return undefined;
  }
  const path = join(options.rootDir, 'packages', 'ar-vc', AUTH_BOOTSTRAP_CONFIG_FILE);
  if (!options.dryRun && !existsSync(path)) {
    throw new Error('initial_vc_bootstrap_config_missing');
  }
  return path;
}

/** The Workers that forward requests to ar-bridge, over the binding whose props it trusts. */
const EXTERNAL_IDP_CALLERS = ['ar-router', 'ar-auth', 'ar-management'] as const;

/**
 * The deployed callers of ar-bridge whose live version was made before its EXTERNAL_IDP binding had
 * props. ar-bridge removes the internal headers of a caller it cannot recognise, so once it is
 * live these lose the tenant's host (no external provider is listed for a tenant found by its
 * host). A caller that is not deployed yet is none of them.
 */
async function externalIdpCallersWithoutProps(
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<WorkerComponent[]> {
  const outdated: WorkerComponent[] = [];
  for (const component of EXTERNAL_IDP_CALLERS) {
    const workerName = getWorkerName(options.env, component);
    const current = await runWithAdaptiveRetry(
      `Reading the ar-bridge binding of ${workerName}`,
      options,
      throttle,
      async () => {
        let deployments: WranglerDeploymentListItem[];
        try {
          deployments = (await callWorkerApi(options, (call) =>
            listWorkerDeployments(workerName, call)
          )) as WranglerDeploymentListItem[];
        } catch (error) {
          if (isWorkerNotFoundRejection(error)) return true;
          throw error;
        }
        for (const active of deployments.at(-1)?.versions ?? []) {
          if (!active.version_id || !active.percentage) continue;
          const versionId = active.version_id;
          const version = (await callWorkerApi(options, (call) =>
            getWorkerVersionDetail(workerName, versionId, call)
          )) as { resources?: { bindings?: unknown } } | null;
          const bindings = version?.resources?.bindings;
          if (!Array.isArray(bindings)) throw new Error('worker_version_binding_readback_invalid');
          const marked = (bindings as { name?: unknown; type?: unknown; text?: unknown }[]).some(
            (binding) =>
              binding.type === 'plain_text' &&
              binding.name === EXTERNAL_IDP_CALLER_VAR &&
              binding.text === EXTERNAL_IDP_CALLER_VAR_VALUE
          );
          if (!marked) return false;
        }
        return true;
      }
    );
    if (!current) outdated.push(component);
  }
  return outdated;
}

/**
 * Refuses an ar-bridge deployment that would leave deployed callers behind (see above), and
 * returns those that this deployment updates: they must be live before ar-bridge is.
 */
async function assertExternalIdpCallersReady(
  options: DeployOptions,
  components: readonly WorkerComponent[],
  throttle: DeploymentThrottle
): Promise<WorkerComponent[]> {
  if (options.dryRun || !components.includes('ar-bridge')) return [];
  // Its callers bind it, so none is deployed where it is not.
  if (options.existingComponents && !options.existingComponents.includes('ar-bridge')) return [];
  const outdated = await externalIdpCallersWithoutProps(options, throttle);
  const left = outdated.filter((component) => !components.includes(component));
  if (left.length > 0) {
    throw new Error(
      `bridge_deploy_requires_callers:${left.join(',')}: the deployed ${left.join(', ')} cannot ` +
        'identify themselves to this ar-bridge yet, and external sign-in would stop working for ' +
        'them. Deploy them first or together with ar-bridge (for example a full deployment ' +
        'without --component, or update --all).'
    );
  }
  return outdated;
}

/** Whether the settings a caller is about to be deployed with have the binding's props. */
function assertExternalIdpCallersRegenerated(
  options: DeployOptions,
  callers: readonly WorkerComponent[]
): void {
  const stale = callers.filter((component) => {
    const path = join(options.rootDir, 'packages', component, 'wrangler.toml');
    return !existsSync(path) || !readFileSync(path, 'utf-8').includes(EXTERNAL_IDP_CALLER_VAR);
  });
  if (stale.length > 0) {
    throw new Error(
      `bridge_deploy_requires_regenerated_callers:${stale.join(',')}: the wrangler settings of ` +
        `${stale.join(', ')} were generated by an older version. Regenerate them (update --all) ` +
        'before deploying ar-bridge.'
    );
  }
}

/** The dependencies with ar-bridge, already deployed, after the callers that must be live first. */
function withBridgeAfterCallers(
  dependencies: Record<WorkerComponent, readonly WorkerComponent[]>
): Record<WorkerComponent, readonly WorkerComponent[]> {
  const graph = { ...dependencies };
  for (const caller of EXTERNAL_IDP_CALLERS) {
    graph[caller] = graph[caller].filter((dependency) => dependency !== 'ar-bridge');
  }
  graph['ar-bridge'] = [...graph['ar-bridge'], ...EXTERNAL_IDP_CALLERS];
  return graph;
}

function clampConcurrency(value: number | undefined): number {
  return Math.min(4, Math.max(1, Math.floor(value ?? DEFAULT_DEPLOY_CONCURRENCY)));
}

function makeThrottle(options: DeployOptions): DeploymentThrottle {
  const concurrency = clampConcurrency(options.concurrency);
  return {
    configuredConcurrency: concurrency,
    currentConcurrency: concurrency,
    blockedUntil: 0,
    transientFailures: 0,
  };
}

function getSleep(options: DeployOptions): (delayMs: number) => Promise<void> {
  return options.sleep ?? ((delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs)));
}

function deploymentAbortError(options: DeployOptions): Error {
  const reason = options.signal?.reason;
  return reason instanceof Error ? reason : new Error('Deployment cancelled');
}

function throwIfDeploymentAborted(options: DeployOptions): void {
  if (options.signal?.aborted) {
    throw deploymentAbortError(options);
  }
}

async function sleepForDeployment(options: DeployOptions, delayMs: number): Promise<void> {
  if (delayMs <= 0) {
    throwIfDeploymentAborted(options);
    return;
  }
  const signal = options.signal;
  if (!signal) {
    await getSleep(options)(delayMs);
    return;
  }
  throwIfDeploymentAborted(options);
  let abortHandler: (() => void) | undefined;
  try {
    await Promise.race([
      getSleep(options)(delayMs),
      new Promise<never>((_resolve, reject) => {
        abortHandler = () => reject(deploymentAbortError(options));
        signal.addEventListener('abort', abortHandler, { once: true });
      }),
    ]);
  } finally {
    if (abortHandler) {
      signal.removeEventListener('abort', abortHandler);
    }
  }
}

function getErrorText(error: unknown): string {
  if (error && typeof error === 'object') {
    const candidate = error as ExecaError & {
      stdout?: unknown;
      stderr?: unknown;
      shortMessage?: unknown;
    };
    const parts = [candidate.shortMessage, candidate.message, candidate.stderr, candidate.stdout]
      .filter((part): part is string => typeof part === 'string' && part.length > 0)
      .filter((part, index, values) => values.indexOf(part) === index);
    if (parts.length > 0) {
      return parts.join('\n');
    }
  }
  return error instanceof Error ? error.message : String(error);
}

export function isLocalDiskExhaustionError(error: unknown): boolean {
  return /\bENOSPC\b|no space left on device|insufficient[ _]local[ _]disk[ _]space/i.test(
    getErrorText(error)
  );
}

function isPartialWorkerTriggerDeploymentFailure(error: unknown): boolean {
  return /some triggers failed to deploy for\s+[^:\n]+:/i.test(getErrorText(error));
}

function escapeRegExpLiteral(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Wrangler printed `Uploaded <worker> (N sec)` and then a Cloudflare read of that same Worker
 * answered "This Worker does not exist on your account" (code 10007, or its 10090/10092
 * variants). The upload already committed; a freshly created Worker is simply not yet visible
 * to the follow-up read. Wrangler aborts before it applies routes, custom domains, or cron
 * triggers, so the recovery is the same as a partial trigger deployment.
 */
function isPostUploadWorkerReadbackNotFound(error: unknown, workerName: string): boolean {
  const text = getErrorText(error);
  const uploaded = new RegExp(`^Uploaded ${escapeRegExpLiteral(workerName)} \\(`, 'm');
  return (
    uploaded.test(text) &&
    /does not exist on your account\.?\s*\[code:\s*(?:10007|10090|10092)\]/i.test(text)
  );
}

/**
 * A read of a Worker whose upload just committed answered as if it were not there yet: the
 * Worker itself is not found, or it is found but its deployment list is still empty. Both are the
 * same propagation lag seen at different stages.
 */
function isFreshWorkerNotYetVisibleError(error: unknown): boolean {
  return /does not exist on your account|\[code:\s*(?:10007|10090|10092)\]|No active baseline deployment found for/i.test(
    getErrorText(error)
  );
}

function classifyRetry(error: unknown): RetryKind {
  if (
    error instanceof NonRetryableDeploymentError ||
    error instanceof DeployConfigLockProofLostAfterMutationError
  ) {
    return 'fatal';
  }
  const message = getErrorText(error);
  if (/\b429\b|rate[ -]?limit|too many requests/i.test(message)) {
    return 'rate-limit';
  }
  // The caller has already read the remote state and could not confirm the change (an unreadable
  // success body or a 408 carries no transient word of its own).
  if (error instanceof WorkerApiOutcomeUnknownError) {
    return 'transient';
  }
  // Wrangler OAuth can briefly return Cloudflare code 10000 even though the same session is
  // accepted moments later. Direct deploys still reconcile remote traffic before replaying, so
  // classifying this exact authentication response as transient does not permit a blind retry.
  if (/authentication error\s*\[code:\s*10000\]/i.test(message)) {
    return 'transient';
  }
  // Wrangler emits this only after the Worker upload/deployment step completed and one or more
  // trigger mutations failed. Trigger reconciliation is idempotent, so a trigger-only retry does
  // not replay the Worker upload or a Durable Object migration.
  if (isPartialWorkerTriggerDeploymentFailure(error)) {
    return 'transient';
  }
  if (/worker_version_(?:d1_)?binding_readback_(?:empty|invalid|invalid_json)/u.test(message)) {
    return 'transient';
  }
  if (
    /\b5\d{2}\b|\b7010\b|\b100146\b|requested Worker version could not be found|service unavailable|internal server error|fetch failed|network error|econnreset|econnrefused|etimedout|enotfound|eai_again|socket hang up|connection reset|timed out|und_err/i.test(
      message
    )
  ) {
    return 'transient';
  }
  return 'fatal';
}

function isProvenPreMutationDeploymentFailure(error: unknown): boolean {
  return /authentication error\s*\[code:\s*10000\]/i.test(getErrorText(error));
}

function getRetryAfterMs(error: unknown): number | undefined {
  const message = getErrorText(error);
  const secondsMatch = message.match(
    /retry-after["']?\s*[:=]\s*["']?(\d+)|retry after\s+(\d+(?:\.\d+)?)\s*s(?:ec(?:ond)?s?)?/i
  );
  const seconds = Number(secondsMatch?.[1] ?? secondsMatch?.[2]);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  return undefined;
}

async function waitForThrottle(
  throttle: DeploymentThrottle,
  options: DeployOptions
): Promise<void> {
  while (true) {
    const deadline = throttle.blockedUntil;
    const delayMs = Math.max(0, deadline - Date.now());
    if (delayMs === 0) {
      return;
    }
    options.onProgress?.(`  ⏳ Cloudflare rate-limit cooldown: ${(delayMs / 1000).toFixed(1)}s`);
    await sleepForDeployment(options, delayMs);
    // A different in-flight command may have observed a newer 429 and extended
    // the shared deadline while this task slept. Never clear that newer block.
    if (throttle.blockedUntil === deadline) {
      throttle.blockedUntil = 0;
      return;
    }
  }
}

async function runWithAdaptiveRetry<T>(
  label: string,
  options: DeployOptions,
  throttle: DeploymentThrottle,
  operation: () => Promise<T>
): Promise<T> {
  const maxAttempts = Math.max(1, options.maxRetries ?? 3);
  const baseDelayMs = Math.max(0, options.retryDelayMs ?? 1000);
  const maxDelayMs = Math.max(baseDelayMs, options.maxRetryDelayMs ?? 300_000);
  const random = options.random ?? Math.random;

  let lastError: unknown;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    throwIfDeploymentAborted(options);
    await waitForThrottle(throttle, options);
    // The first try is just the step; only a retry says which attempt it is.
    options.onProgress?.(
      attempt === 1 ? `${label}...` : `${label}... (attempt ${attempt} of ${maxAttempts})`
    );

    try {
      return await operation();
    } catch (error) {
      lastError = error;
      const kind = classifyRetry(error);
      const safeMessage = sanitizeDeploymentErrorMessage(getErrorText(error));
      options.onProgress?.(`  ✗ Attempt ${attempt} failed: ${safeMessage}`);

      if (kind === 'fatal' || attempt === maxAttempts) {
        throw error;
      }

      let delayMs: number;
      if (kind === 'rate-limit') {
        delayMs = Math.min(maxDelayMs, getRetryAfterMs(error) ?? maxDelayMs);
        throttle.currentConcurrency = 1;
        throttle.blockedUntil = Math.max(throttle.blockedUntil, Date.now() + delayMs);
      } else {
        throttle.transientFailures++;
        if (throttle.transientFailures >= 2) {
          throttle.currentConcurrency = 1;
        }
        const exponentialCap = Math.min(maxDelayMs, baseDelayMs * 2 ** (attempt - 1));
        delayMs = exponentialCap === 0 ? 0 : Math.max(1, Math.floor(random() * exponentialCap));
        throttle.blockedUntil = Math.max(throttle.blockedUntil, Date.now() + delayMs);
      }

      options.onProgress?.(`  ⏳ Retrying in ${(delayMs / 1000).toFixed(1)}s...`);
    }
  }

  throw lastError;
}

/** A Cloudflare rejection that means the Worker or version does not exist (Wrangler's test). */
function isWorkerNotFoundRejection(error: unknown): boolean {
  return (
    isWorkerApiRejection(error) &&
    /does not exist|not found|\b10007\b|\b404\b/i.test(getErrorText(error))
  );
}

/** A 2xx Cloudflare response whose result was not the expected shape. */
function isInvalidWorkerApiResponse(error: unknown): boolean {
  return (
    error instanceof Error &&
    /^Cloudflare Worker [a-z ]+ returned an invalid response$/u.test(error.message)
  );
}

/** Transport options for a remote Worker REST call made on behalf of this deployment. */
function workerApiCallOptions(options: DeployOptions): WorkerApiCallOptions {
  const accountId = options.cloudflareAccountId ?? options.deploymentLease?.accountId;
  return {
    ...(accountId ? { accountId } : {}),
    ...(options.signal ? { signal: options.signal } : {}),
  };
}

/**
 * Run one Worker REST call with the deployment's account and cancellation. The request is
 * aborted with the deployment signal, and a cancelled deployment reports its own abort reason.
 */
async function callWorkerApi<T>(
  options: DeployOptions,
  request: (call: WorkerApiCallOptions) => Promise<T>
): Promise<T> {
  throwIfDeploymentAborted(options);
  try {
    return await request(workerApiCallOptions(options));
  } catch (error) {
    if (options.signal?.aborted) throw deploymentAbortError(options);
    throw error;
  }
}

/** Whether the Worker's newest deployment already routes exactly this traffic. */
async function workerTrafficAlreadyActive(
  workerName: string,
  traffic: ReadonlyArray<{ versionId: string; percentage: number }>,
  options: DeployOptions
): Promise<boolean> {
  const deployments = await callWorkerApi(options, (call) =>
    listWorkerDeployments(workerName, call)
  );
  const active = deployments.at(-1) as
    | { versions?: Array<{ version_id?: unknown; percentage?: unknown }> }
    | undefined;
  const versions = Array.isArray(active?.versions) ? active.versions : [];
  return (
    versions.length === traffic.length &&
    traffic.every((wanted) =>
      versions.some(
        (version) =>
          version.version_id === wanted.versionId &&
          Number(version.percentage) === wanted.percentage
      )
    )
  );
}

/** Reads after an unknown outcome: right away, then after a short wait for readback lag. */
const WORKER_MUTATION_CONFIRM_DELAYS_MS = [0, 1_000, 3_000] as const;

/**
 * After a Worker mutation whose outcome is unknown (timeout, network failure, 5xx/408, unreadable
 * success body), read the remote state a few times, whatever attempt of the deploy retry this was,
 * and report whether the intended change is visible. A read that fails counts as not yet visible.
 */
async function confirmWorkerMutationAfterUnknownOutcome(
  options: DeployOptions,
  confirm: () => Promise<boolean>
): Promise<boolean> {
  const maxDelayMs = Math.max(0, options.maxRetryDelayMs ?? 300_000);
  let rateLimited: Error | undefined;
  let waitMs = 0;
  for (const delayMs of WORKER_MUTATION_CONFIRM_DELAYS_MS) {
    await sleepForDeployment(options, Math.max(delayMs, waitMs));
    waitMs = 0;
    try {
      if (await confirm()) return true;
      rateLimited = undefined;
    } catch (error) {
      // An unread state counts as not yet visible. A rate-limited read waits for its Retry-After
      // before the next read; a cancelled deployment stops at the next sleep.
      if (classifyRetry(error) === 'rate-limit') {
        rateLimited = error instanceof Error ? error : new Error(getErrorText(error));
        waitMs = Math.min(maxDelayMs, getRetryAfterMs(error) ?? maxDelayMs);
      } else {
        rateLimited = undefined;
      }
    }
  }
  throwIfDeploymentAborted(options);
  // Hand a rate limit to the deploy retry, which then waits for it before any resend.
  if (rateLimited) throw rateLimited;
  return false;
}

/**
 * Create a deployment for this traffic. A POST whose outcome is unknown may have committed, so the
 * active deployment is read before the error reaches the deploy retry; when it already routes this
 * traffic the promotion is done. When the change cannot be confirmed the error is rethrown and the
 * deploy retry may send it again: that can only record another deployment of identical traffic,
 * which leaves routing unchanged.
 */
async function createWorkerDeploymentReconciled(
  workerName: string,
  traffic: ReadonlyArray<{ versionId: string; percentage: number }>,
  options: DeployOptions
): Promise<void> {
  try {
    await callWorkerApi(options, (call) => createWorkerDeployment(workerName, traffic, call));
  } catch (error) {
    if (!(error instanceof WorkerApiOutcomeUnknownError)) throw error;
    if (
      await confirmWorkerMutationAfterUnknownOutcome(options, () =>
        workerTrafficAlreadyActive(workerName, traffic, options)
      )
    ) {
      return;
    }
    throw error;
  }
}

/** `<version-id>@<percentage>%` traffic specs as Cloudflare deployment versions. */
function parseTrafficSpecs(
  specs: readonly string[]
): Array<{ versionId: string; percentage: number }> {
  return specs.map((spec) => {
    const match = /^([^@\s]+)@(\d+(?:\.\d+)?)%$/u.exec(spec);
    if (!match) throw new NonRetryableDeploymentError('Invalid Worker traffic specification');
    return { versionId: match[1], percentage: Number(match[2]) };
  });
}

function getConfigArgs(options: DeployOptions): string[] {
  // Wrangler prefers wrangler.jsonc when both formats exist. Setup owns the generated
  // wrangler.toml projection, so always select it explicitly.
  return ['--config', options.configFile ?? 'wrangler.toml'];
}

/** Variables this deployment replaces: `--var` for Wrangler, written into the document for cf. */
function getVarOverrides(
  component: WorkerComponent,
  options: DeployOptions
): Readonly<Record<string, string>> | undefined {
  const vars = options.varsByComponent?.[component];
  if (!vars) {
    return undefined;
  }
  // The cold place was verified against the lock; a CLI override would replace it afterwards.
  if (Object.keys(vars).some((name) => name.startsWith('AUTHRIM_LOG_ARCHIVE_COLD_')))
    throw new Error('log_archive_cold_identity_var_override_refused');
  // The family ids come from the lock only (append-only); an override would replace them.
  if (Object.prototype.hasOwnProperty.call(vars, TOKEN_FAMILY_ID_VAR))
    throw new Error(TOKEN_FAMILY_ID_MISMATCH);
  return vars;
}

function getVarArgs(component: WorkerComponent, options: DeployOptions): string[] {
  return Object.entries(getVarOverrides(component, options) ?? {}).flatMap(([name, value]) => [
    '--var',
    `${name}:${value}`,
  ]);
}

function generatedWorkerLogArchiveCold(
  component: WorkerComponent,
  options: Partial<Pick<DeployOptions, 'rootDir' | 'env' | 'configFile'>>
): boolean {
  if (!options.rootDir || !options.env) return false;
  const path = resolve(
    options.rootDir,
    'packages',
    component,
    options.configFile ?? 'wrangler.toml'
  );
  return existsSync(path) && parseGeneratedLogArchiveCold(readFileSync(path, 'utf8'), options.env);
}

function generatedWorkerLogArchiveMode(
  component: WorkerComponent,
  options: Partial<Pick<DeployOptions, 'rootDir' | 'env' | 'configFile'>>
): LogArchiveMode | undefined {
  if (!options.rootDir || !options.env) return undefined;
  const path = resolve(
    options.rootDir,
    'packages',
    component,
    options.configFile ?? 'wrangler.toml'
  );
  if (!existsSync(path)) return undefined;
  const mode = parseGeneratedLogArchiveMode(readFileSync(path, 'utf8'), options.env);
  if (!mode && (LOG_ARCHIVE_PRODUCER_COMPONENTS as readonly WorkerComponent[]).includes(component))
    throw new Error('log_archive_mode_required');
  if (mode && !implementedLogArchiveModes().includes(mode))
    throw new Error(`log_archive_mode_not_implemented:${mode}`);
  return mode;
}

function effectiveWorkerDependencies(
  options: Pick<DeployOptions, 'rootDir' | 'env'>
): Record<WorkerComponent, readonly WorkerComponent[]> {
  const graph: Record<WorkerComponent, readonly WorkerComponent[]> = {
    ...WORKER_DEPLOYMENT_DEPENDENCIES,
  };
  if (generatedWorkerLogArchiveMode('ar-lib-core', options)) {
    graph['ar-lib-core'] = ['ar-control'];
    graph['ar-plugin-runner'] = ['ar-lib-core'];
  }
  return graph;
}

/** Include generated binding dependencies when verifying the existing deployment inventory. */
export function resolveWorkerDeploymentScope(
  options: Pick<DeployOptions, 'rootDir' | 'env'>,
  selected: readonly WorkerComponent[]
): WorkerComponent[] {
  const dependencies = effectiveWorkerDependencies(options);
  const scope = new Set<WorkerComponent>();
  const visit = (component: WorkerComponent): void => {
    if (scope.has(component)) return;
    scope.add(component);
    for (const dependency of dependencies[component]) visit(dependency);
  };
  for (const component of selected) visit(component);
  return CORE_WORKER_COMPONENTS.filter((component) => scope.has(component));
}

function getSecretsForWorker(
  component: WorkerComponent,
  secrets: Readonly<Record<string, string>> | undefined,
  options: Pick<DeployOptions, 'rootDir' | 'env' | 'configFile' | 'replicationWriter'>
): Record<string, string> {
  if (!secrets) {
    return {};
  }
  return Object.fromEntries(
    getSecretNamesForWorker(component, {
      logArchive: Boolean(generatedWorkerLogArchiveMode(component, options)),
      logArchiveCold: generatedWorkerLogArchiveCold(component, options),
      replicationWriter: options.replicationWriter,
    })
      // A blank value is never sent: it would replace a working secret with nothing.
      .filter((name) => secrets[name] !== undefined && secrets[name].trim() !== '')
      .map((name) => [name, secrets[name]])
  );
}

async function createTemporarySecretFile(
  secrets: Readonly<Record<string, string>>
): Promise<TemporarySecretFile | undefined> {
  if (Object.keys(secrets).length === 0) {
    return undefined;
  }
  const directory = await mkdtemp(join(tmpdir(), 'authrim-wrangler-secrets-'));
  const path = join(directory, 'secrets.json');
  try {
    await writeFile(path, JSON.stringify(secrets), { encoding: 'utf-8', mode: 0o600 });
    await chmod(path, 0o600);
    return {
      path,
      cleanup: () => rm(directory, { recursive: true, force: true }),
    };
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

/**
 * For an environment switched to cf: every Worker of this run must have a cf document generated
 * with its current wrangler.toml, and the pinned cf must be installed. Checked for all of them
 * before the first one is deployed, so a Worker cf cannot express stops the run while nothing has
 * changed, instead of leaving the environment half deployed.
 */
async function assertCfWorkerDeployInputs(
  options: DeployOptions,
  components: readonly WorkerComponent[]
): Promise<void> {
  if (components.length === 0 || (await resolveWorkerDeployTool(options)) !== 'cf') return;
  resolveCfEntry();
  const failures: string[] = [];
  for (const component of components) {
    try {
      await readCfWorkerDeployDocument({ rootDir: options.rootDir, env: options.env, component });
    } catch (error) {
      failures.push(error instanceof Error ? error.message : String(error));
    }
  }
  if (failures.length > 0) throw new Error(`cf_worker_deploy_not_ready:${failures.join(',')}`);
}

/**
 * The same check for the bootstrap configurations a first deployment uploads before the full
 * ones: each must have a current cf form, or the deployment stops before its first upload.
 */
async function assertCfBootstrapDeployInputs(
  options: DeployOptions,
  bootstrapConfigFiles: Readonly<Partial<Record<WorkerComponent, string | undefined>>>
): Promise<void> {
  const selected = (Object.entries(bootstrapConfigFiles) as Array<[WorkerComponent, string?]>)
    .filter((entry): entry is [WorkerComponent, string] => entry[1] !== undefined)
    .sort(([left], [right]) => left.localeCompare(right));
  // A dry run writes no bootstrap configuration, so there is nothing to compare.
  if (selected.length === 0 || options.dryRun) return;
  if ((await resolveWorkerDeployTool(options)) !== 'cf') return;
  const failures: string[] = [];
  for (const [component, configFile] of selected) {
    try {
      await readCfWorkerDeployDocument({
        rootDir: options.rootDir,
        env: options.env,
        component,
        bootstrapConfigFile: cfBootstrapConfigFile(
          join(options.rootDir, 'packages', component),
          component,
          configFile
        ),
      });
    } catch (error) {
      failures.push(`${error instanceof Error ? error.message : String(error)}:bootstrap`);
    }
  }
  if (failures.length > 0) throw new Error(`cf_worker_deploy_not_ready:${failures.join(',')}`);
}

/** Start cf for a Worker command, with the pinned version and Setup's defaults for a cf child. */
function runCfWorkerCommand(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  command: CfWorkerCommand,
  env: Readonly<Record<string, string>>
) {
  const cf = cfWorkerCommandInvocation(options.env, command, env);
  return execa(cf.file, cf.args, {
    cwd: context.packageDir,
    reject: true,
    cancelSignal: options.signal,
    env: cf.env,
    extendEnv: false,
    // A confirmation prompt stops at once instead of waiting for an answer nobody gives.
    stdin: 'ignore',
  });
}

/** Upload the Worker and activate it (`deploy`) or keep it inactive (`versions upload`). */
function runWorkerUploadCommand(
  wranglerCommand: 'deploy' | 'versions upload',
  tool: WorkerDeployTool,
  context: WorkerDeploymentContext,
  options: DeployOptions,
  secretFile: TemporarySecretFile | undefined,
  env: Readonly<Record<string, string>>
) {
  if (tool === 'cf') {
    // The environment, the variables and the bundling flags are in the files Setup staged.
    return runCfWorkerCommand(
      context,
      options,
      {
        kind: wranglerCommand === 'deploy' ? 'deploy' : 'versions create',
        secretsFile: secretFile?.path,
      },
      env
    );
  }
  return execa(
    'pnpm',
    [
      'exec',
      'wrangler',
      ...wranglerCommand.split(' '),
      ...WORKER_BUNDLE_UPLOAD_ARGS,
      ...getConfigArgs(options),
      '--env',
      options.env,
      ...getVarArgs(context.component, options),
      ...(secretFile ? ['--secrets-file', secretFile.path] : []),
    ],
    {
      cwd: context.packageDir,
      reject: true,
      cancelSignal: options.signal,
      // Wrangler uploads to the Worker this variable names instead of the one in the
      // configuration. Ownership, the lease and the ticket were checked for the configured Worker
      // only, so a value inherited from the caller's shell is dropped (cf: `cfChildEnv`).
      env: { ...env, WRANGLER_CI_OVERRIDE_NAME: undefined },
    }
  );
}

/** Apply (or, as a dry run, only check) the Worker's routes, custom domains and cron triggers. */
async function runWorkerTriggersCommand(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  dryRun: boolean
): Promise<unknown> {
  if ((await resolveWorkerDeployTool(options)) === 'cf') {
    // cf builds the Worker to read its triggers, so the build guard needs a ticket here as well.
    return runManagedWranglerBuild(context, options, 'deploy', (managedEnv) =>
      runCfWorkerCommand(context, options, { kind: 'triggers deploy', dryRun }, managedEnv)
    );
  }
  await removeCfBuildOutput(context.packageDir);
  return execa(
    'pnpm',
    [
      'exec',
      'wrangler',
      'triggers',
      'deploy',
      ...(dryRun ? ['--dry-run'] : []),
      ...getConfigArgs(options),
      '--env',
      options.env,
    ],
    { cwd: context.packageDir, reject: true, cancelSignal: options.signal }
  );
}

/**
 * The Durable Object code update precondition of a Wrangler deployment: the configuration Wrangler
 * will read (a retained, hand-edited `wrangler.toml` included) must carry the immediate strategy
 * for the environment section it uses. Fails before anything is uploaded.
 */
export function wranglerConfigHasImmediateCodeUpdate(content: string, env: string): boolean {
  const section = extractEnvironmentSectionFromToml(content, env);
  const table = new RegExp(
    `^\\[env\\.${env.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\.durable_objects\\.code_update_strategy\\]\\s*(?:#.*)?$`
  );
  const lines = section.split('\n').map((line) => line.trim());
  const start = lines.findIndex((line) => table.test(line));
  if (start === -1) return false;
  for (const line of lines.slice(start + 1)) {
    if (line.startsWith('[')) return false;
    if (/^mode\s*=\s*["']immediate["']\s*(?:#.*)?$/.test(line)) return true;
  }
  return false;
}

async function assertWranglerCodeUpdateStrategy(
  context: WorkerDeploymentContext,
  options: DeployOptions
): Promise<void> {
  if (context.component !== 'ar-lib-core') return;
  let content: string;
  try {
    content = await readFile(
      join(context.packageDir, options.configFile ?? 'wrangler.toml'),
      'utf8'
    );
  } catch {
    throw new Error('wrangler_code_update_strategy_missing:ar-lib-core');
  }
  if (!wranglerConfigHasImmediateCodeUpdate(content, options.env)) {
    throw new Error(
      `wrangler_code_update_strategy_missing:ar-lib-core: add [env.${options.env}.durable_objects.code_update_strategy] with mode = "immediate" to the retained wrangler.toml (or regenerate it)`
    );
  }
}

async function runManagedWranglerBuild<T>(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  wranglerCommand: 'deploy' | 'versions upload',
  operation: (managedEnv: Readonly<Record<string, string>>, tool: WorkerDeployTool) => Promise<T>,
  /** Use this CLI instead of the one the environment deploys with (`isCfApiUpdatedWorkerRefusal`). */
  forcedTool?: WorkerDeployTool
): Promise<T> {
  await assertDeployConfigLockProof(options);
  const tool = forcedTool ?? (await resolveWorkerDeployTool(options));
  // cf has no `--config`: it always reads the package's own configuration. The only other file
  // a deployment selects is the bootstrap configuration, whose cf form Setup staged beside the
  // master files; anything else is refused here.
  const cfBootstrap =
    tool === 'cf'
      ? cfBootstrapConfigFile(context.packageDir, context.component, options.configFile)
      : undefined;
  // Wrangler refuses a package that still holds what a cf deployment built there.
  if (tool === 'wrangler') await removeCfBuildOutput(context.packageDir);
  const managedEnvironmentExists = existsSync(
    join(options.rootDir, '.authrim', options.env, 'config.json')
  );
  if (options.requireManagedArtifactVerification || managedEnvironmentExists) {
    const [status] = await checkWranglerStatus({
      baseDir: options.rootDir,
      env: options.env,
      packagesDir: join(options.rootDir, 'packages'),
      components: [context.component],
    });
    if (!status?.masterExists || !status.deployExists || !status.inSync) {
      throw new Error(`managed_worker_deploy_config_mismatch:${context.component}`);
    }
  }
  // The retained package configuration is what Wrangler reads: check it, not the generated master.
  if (tool === 'wrangler') await assertWranglerCodeUpdateStrategy(context, options);
  // Written right before use, under the same workspace lock as the package's wrangler.toml.
  const cfConfigFile =
    tool === 'cf'
      ? (
          await stageCfWorkerDeployFiles({
            rootDir: options.rootDir,
            env: options.env,
            component: context.component,
            packageDir: context.packageDir,
            ...(cfBootstrap === undefined ? {} : { bootstrapConfigFile: cfBootstrap }),
            vars: getVarOverrides(context.component, options),
          })
        ).configFile
      : undefined;
  const ticket = await createManagedWorkerDeployTicket({
    // A cf build always runs as Wrangler's `deploy`, whichever cf command started it.
    wranglerCommand: tool === 'cf' ? 'deploy' : wranglerCommand,
    component: context.component,
    environment: options.env,
    workerName: context.workerName,
    packageDir: context.packageDir,
    configFile: cfConfigFile ?? options.configFile,
    guardAlwaysRuns: tool === 'cf',
  });
  if (!ticket) {
    await assertDeployConfigLockProof(options);
    const result = await operation({}, tool);
    await assertDeployConfigLockProofAfterMutation(options);
    return result;
  }

  try {
    await assertDeployConfigLockProof(options);
    const result = await operation(ticket.env, tool);
    await assertDeployConfigLockProofAfterMutation(options);
    await ticket.assertConsumed();
    return result;
  } finally {
    await ticket.cleanup();
  }
}

interface WranglerVersionBinding {
  name?: unknown;
  type?: unknown;
  id?: unknown;
}

function parseWorkerVersionD1Bindings(version: unknown): Record<string, string> {
  if (version === null || version === undefined) {
    throw new Error('worker_version_binding_readback_empty');
  }
  if (typeof version !== 'object' || Array.isArray(version)) {
    throw new Error('worker_version_binding_readback_invalid');
  }
  const parsed = version as { resources?: { bindings?: WranglerVersionBinding[] } };
  if (!Array.isArray(parsed.resources?.bindings)) {
    throw new Error('worker_version_binding_readback_invalid');
  }

  const bindings: Record<string, string> = {};
  for (const binding of parsed.resources.bindings) {
    if (binding.type !== 'd1') continue;
    if (typeof binding.name !== 'string' || typeof binding.id !== 'string') {
      throw new Error('worker_version_d1_binding_readback_invalid');
    }
    if (bindings[binding.name] !== undefined) {
      throw new Error(`worker_version_d1_binding_duplicate:${binding.name}`);
    }
    bindings[binding.name] = binding.id;
  }
  return bindings;
}

function describeD1BindingMismatch(
  expected: Readonly<Record<string, string>>,
  actual: Readonly<Record<string, string>>
): string | undefined {
  const names = Array.from(new Set([...Object.keys(expected), ...Object.keys(actual)])).sort();
  const mismatches = names.filter((name) => expected[name] !== actual[name]);
  return mismatches.length > 0 ? mismatches.join(',') : undefined;
}

async function verifyUploadedWorkerD1Bindings(
  context: WorkerDeploymentContext,
  cloudflareVersionId: string,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<void> {
  if (!(await hasManagedWorkerDeployGuard(context.packageDir, options.configFile))) {
    return;
  }

  const configContent = await readFile(
    resolve(context.packageDir, options.configFile ?? 'wrangler.toml'),
    'utf8'
  );
  const expected = parseWranglerToml(configContent, options.env).d1;
  const actual = await runWithAdaptiveRetry(
    `Verifying D1 bindings for ${context.workerName} version`,
    options,
    throttle,
    async () => {
      const version = await callWorkerApi(options, (call) =>
        getWorkerVersionDetail(context.workerName, cloudflareVersionId, call)
      );
      // A successful read can still yield a temporarily empty or incomplete readback. Parse
      // inside the bounded retry so only transport/readback failures retry; the actual binding
      // contract mismatch below remains immediately fatal.
      return parseWorkerVersionD1Bindings(version);
    }
  );
  const mismatch = describeD1BindingMismatch(expected, actual);
  if (mismatch) {
    throw new Error(`worker_version_d1_binding_mismatch:${mismatch}`);
  }
  options.onProgress?.(
    `  ✓ ${context.workerName} version D1 bindings verified (${Object.keys(expected).length})`
  );
}

async function getWorkerDeploymentContext(
  component: WorkerComponent,
  options: DeployOptions
): Promise<WorkerDeploymentContext | DeployResult> {
  const startedAt = Date.now();
  if (!isValidComponent(component)) {
    return {
      component,
      workerName: '',
      success: false,
      error: 'Invalid component name',
      duration: Date.now() - startedAt,
    };
  }
  if (!isValidEnv(options.env)) {
    return {
      component,
      workerName: '',
      success: false,
      error: 'Invalid environment name',
      duration: Date.now() - startedAt,
    };
  }

  const workerName = getWorkerName(options.env, component);
  const packageDir = join(options.rootDir, 'packages', component);
  if (!existsSync(packageDir)) {
    return {
      component,
      workerName,
      success: false,
      error: 'Package directory not found',
      duration: Date.now() - startedAt,
    };
  }
  const wranglerConfigPath = join(packageDir, 'wrangler.toml');
  if (!existsSync(wranglerConfigPath)) {
    return {
      component,
      workerName,
      success: false,
      error: 'Wrangler config not found',
      duration: Date.now() - startedAt,
    };
  }

  return {
    component,
    workerName,
    packageDir,
    packageVersion: (await getPackageVersion(packageDir)) ?? undefined,
    // Durable Object migrations cannot participate safely in a gradual/versioned
    // deployment. Wrangler deploy applies them as one direct mutation.
    requiresDirectDeployment: (await readFile(wranglerConfigPath, 'utf-8')).includes(
      '[[migrations]]'
    ),
    startedAt,
  };
}

function isDeployResult(context: WorkerDeploymentContext | DeployResult): context is DeployResult {
  return 'success' in context;
}

function deploymentFailure(context: WorkerDeploymentContext, error: unknown): DeployResult {
  return {
    component: context.component,
    workerName: context.workerName,
    success: false,
    error: sanitizeDeploymentErrorMessage(getErrorText(error) || 'Unknown error'),
    version: context.packageVersion,
    duration: Date.now() - context.startedAt,
  };
}

const deployWorkerDirect = workerStep(deployWorkerDirectUntimed);

async function deployWorkerDirectUntimed(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<DeployResult> {
  let secretFile: TemporarySecretFile | undefined;
  let outputDirectory: string | undefined;
  let deployedVersionId: string | undefined;
  let cloudflareScriptTag: string | undefined;
  let deploymentMayBeLive = false;
  try {
    await options.workerScriptOwnership?.assertBeforeMutation(context.workerName);
    secretFile = await createTemporarySecretFile(
      getSecretsForWorker(context.component, options.secrets, options)
    );
    outputDirectory = await mkdtemp(join(tmpdir(), 'authrim-wrangler-output-'));
    const commandResult = await runWithAdaptiveRetry(
      `Deploying ${context.workerName}`,
      options,
      throttle,
      async () => {
        let commandError: unknown;
        try {
          const result = await runAuthorizedWorkerMutation(context, options, throttle, () =>
            runManagedWranglerBuild(context, options, 'deploy', async (managedEnv, tool) => {
              try {
                const deployed = await runWorkerUploadCommand(
                  'deploy',
                  tool,
                  context,
                  options,
                  secretFile,
                  {
                    ...managedEnv,
                    WRANGLER_OUTPUT_FILE_DIRECTORY: outputDirectory!,
                    // Post-upload recovery reads Wrangler's `Uploaded <worker>` line, which a
                    // parent WRANGLER_LOG=warn would suppress.
                    WRANGLER_LOG: 'log',
                  }
                );
                // Wrangler deploy is atomic: once the command returns, its version may already
                // be serving traffic even if capability-consumption verification fails next.
                deploymentMayBeLive = true;
                return deployed;
              } catch (error) {
                commandError = error;
                throw error;
              }
            })
          );
          return {
            stdout: String(result.stdout),
            adoptedVersionId: undefined as string | undefined,
          };
        } catch (error) {
          // An authorization/fencing/ticket error is not evidence that the provider mutation was
          // rejected. Never let the generic transient classifier replay a direct deployment here.
          if (commandError !== error) {
            if (commandError === undefined && !deploymentMayBeLive) {
              // Configuration, authorization, or build preparation failed before Wrangler began
              // the provider mutation. Preserve its exact error and normal retry classification.
              throw error;
            }
            throw new NonRetryableDeploymentError(
              `Direct deployment state became unverifiable for ${context.workerName}`
            );
          }

          const structuredVersionId = await readVersionIdFromStructuredOutput(outputDirectory!, '');
          if (structuredVersionId) {
            deploymentMayBeLive = true;
            options.onProgress?.(
              `  ✓ Adopted committed ${context.workerName} deployment ${structuredVersionId} after response loss`
            );
            return { stdout: '', adoptedVersionId: structuredVersionId };
          }

          const readbackNotFound = isPostUploadWorkerReadbackNotFound(error, context.workerName);
          if (isPartialWorkerTriggerDeploymentFailure(error) || readbackNotFound) {
            deploymentMayBeLive = true;
            try {
              const whileVisible = <T>(operation: () => Promise<T>) =>
                readbackNotFound
                  ? retryWhileFreshWorkerInvisible(context.workerName, options, operation)
                  : operation();
              const snapshot = await whileVisible(() =>
                readWorkerTrafficSnapshot(context, options, throttle)
              );
              const activeVersionId = sourceVersionFromSnapshot(context.workerName, snapshot);
              // Wrangler uploads and activates the Worker before it applies routes, custom
              // domains, or cron triggers. A trigger-only failure therefore turns a fresh
              // target from "absent" into a live script. Journal the exact committed Version
              // and immutable script tag before retrying triggers; otherwise the ownership
              // guard correctly sees a live name where absence was expected and mistakes our
              // own partial deployment for a same-name race.
              await options.workerScriptOwnership?.checkpointCommittedVersion(
                context.workerName,
                activeVersionId
              );
              await options.workerScriptOwnership?.captureAfterMutation(context.workerName);
              options.onProgress?.(
                `  ⏳ ${context.workerName} code is active; retrying only its failed triggers...`
              );
              await whileVisible(() => applyWorkerTriggers(context, options, throttle));
              options.onProgress?.(
                `  ✓ ${context.workerName} triggers reconciled without replaying the Worker upload`
              );
              return { stdout: '', adoptedVersionId: activeVersionId };
            } catch (recoveryError) {
              throw new NonRetryableDeploymentError(
                `Partial trigger deployment recovery failed for ${context.workerName}: ${sanitizeDeploymentErrorMessage(
                  getErrorText(recoveryError)
                )}`
              );
            }
          }

          // An explicit authentication rejection is evidence that Cloudflare did not begin the
          // Worker mutation. It is safe to replay after the bounded OAuth backoff above. A 5xx,
          // timeout, or connection loss is not: deployment visibility can lag, so an immediate
          // unchanged readback cannot prove that a deploy (especially a DO migration) did not
          // commit. Those ambiguous outcomes fail closed and resume only after operator readback.
          if (isProvenPreMutationDeploymentFailure(error)) {
            throw error;
          }
          if (classifyRetry(error) === 'fatal') {
            throw error;
          }
          throw new NonRetryableDeploymentError(
            `Direct deployment outcome is ambiguous for ${context.workerName}`
          );
        }
      }
    );
    deployedVersionId =
      commandResult.adoptedVersionId ??
      (await readVersionIdFromStructuredOutput(outputDirectory, commandResult.stdout));
    if (!deployedVersionId) {
      throw new Error('Wrangler did not report the deployed Cloudflare Version ID');
    }
    await options.workerScriptOwnership?.checkpointCommittedVersion(
      context.workerName,
      deployedVersionId
    );
    cloudflareScriptTag = await options.workerScriptOwnership?.captureAfterMutation(
      context.workerName
    );
    if (await hasManagedWorkerDeployGuard(context.packageDir, options.configFile)) {
      await verifyUploadedWorkerD1Bindings(context, deployedVersionId, options, throttle);
    }
    options.onProgress?.(`  ✓ ${context.workerName} deployed successfully`);
    return {
      component: context.component,
      workerName: context.workerName,
      success: true,
      deployedAt: new Date().toISOString(),
      version: context.packageVersion,
      cloudflareVersionId: deployedVersionId,
      cloudflareScriptTag,
      duration: Date.now() - context.startedAt,
    };
  } catch (error) {
    return {
      ...deploymentFailure(context, error),
      ...(deploymentMayBeLive
        ? {
            trafficCommitted: true,
            cloudflareVersionId: deployedVersionId,
            cloudflareScriptTag,
          }
        : {}),
    };
  } finally {
    await Promise.allSettled([
      secretFile?.cleanup(),
      outputDirectory ? rm(outputDirectory, { recursive: true, force: true }) : undefined,
    ]);
  }
}

async function readVersionIdFromStructuredOutput(
  outputDirectory: string,
  stdout: unknown
): Promise<string | undefined> {
  const payloads: string[] = [];
  try {
    for (const entry of await readdir(outputDirectory, { withFileTypes: true })) {
      if (entry.isFile()) {
        payloads.push(await readFile(join(outputDirectory, entry.name), 'utf-8'));
      }
    }
  } catch {
    // The stdout fallback below keeps diagnostics useful if Wrangler could not write output.
  }
  if (typeof stdout === 'string') {
    payloads.push(stdout);
  }

  for (const payload of payloads) {
    for (const line of payload.split(/\r?\n/)) {
      try {
        const event = JSON.parse(line) as { type?: string; version_id?: unknown };
        if (
          (event.type === 'version-upload' || event.type === 'deploy') &&
          typeof event.version_id === 'string'
        ) {
          return event.version_id;
        }
      } catch {
        // Structured files are NDJSON; human-readable stdout is expected to fail JSON parsing.
      }
    }
  }
  return undefined;
}

/**
 * Whether cf refused to upload a version because the Worker was last updated through the API.
 *
 * `cf workers versions create` always runs Wrangler's strict mode, and strict mode without a
 * terminal stops at "last updated via the script API" instead of asking. Setup itself updates
 * Workers through the API (the provisioning credentials of ar-control, retired secrets, secrets
 * uploaded on their own), so the next deployment of such a Worker would always stop there. cf has
 * no option to continue. Wrangler's own `versions upload` is strict only when asked to be.
 */
export function isCfApiUpdatedWorkerRefusal(error: unknown): boolean {
  if (error === null || typeof error !== 'object') return false;
  const { message, stdout, stderr, all } = error as Record<string, unknown>;
  return [message, stdout, stderr, all].some(
    (text) => typeof text === 'string' && text.includes('last updated via the script API')
  );
}

const uploadWorkerVersion = workerStep(uploadWorkerVersionUntimed);

async function uploadWorkerVersionUntimed(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<DeployResult> {
  let secretFile: TemporarySecretFile | undefined;
  let outputDirectory: string | undefined;
  try {
    await options.workerScriptOwnership?.assertBeforeMutation(context.workerName);
    secretFile = await createTemporarySecretFile(
      getSecretsForWorker(context.component, options.secrets, options)
    );
    outputDirectory = await mkdtemp(join(tmpdir(), 'authrim-wrangler-output-'));
    const upload = (forcedTool?: WorkerDeployTool) =>
      runWithAdaptiveRetry(`Uploading version for ${context.workerName}`, options, throttle, () =>
        runAuthorizedWorkerMutation(context, options, throttle, () =>
          runManagedWranglerBuild(
            context,
            options,
            'versions upload',
            (managedEnv, tool) =>
              runWorkerUploadCommand('versions upload', tool, context, options, secretFile, {
                ...managedEnv,
                WRANGLER_OUTPUT_FILE_DIRECTORY: outputDirectory!,
              }),
            forcedTool
          )
        )
      );
    let commandResult: Awaited<ReturnType<typeof upload>>;
    try {
      commandResult = await upload();
    } catch (error) {
      if (!isCfApiUpdatedWorkerRefusal(error) || (await resolveWorkerDeployTool(options)) !== 'cf')
        throw error;
      // cf stopped before uploading anything, so nothing of this attempt is on Cloudflare.
      options.onProgress?.(
        `  ↷ ${context.workerName} was last updated through the API, which cf refuses to upload over; uploading this version with Wrangler instead`
      );
      commandResult = await upload('wrangler');
    }
    const versionId = await readVersionIdFromStructuredOutput(
      outputDirectory,
      commandResult.stdout
    );
    if (!versionId) {
      throw new Error('Wrangler did not report the uploaded Cloudflare Version ID');
    }
    await options.workerScriptOwnership?.checkpointCommittedVersion(context.workerName, versionId);
    const cloudflareScriptTag = await options.workerScriptOwnership?.captureAfterMutation(
      context.workerName
    );
    await verifyUploadedWorkerD1Bindings(context, versionId, options, throttle);
    options.onProgress?.(`  ✓ ${context.workerName} version uploaded`);
    return {
      component: context.component,
      workerName: context.workerName,
      success: true,
      version: context.packageVersion,
      cloudflareVersionId: versionId,
      cloudflareScriptTag,
      duration: Date.now() - context.startedAt,
    };
  } catch (error) {
    return deploymentFailure(context, error);
  } finally {
    await Promise.allSettled([
      secretFile?.cleanup(),
      outputDirectory ? rm(outputDirectory, { recursive: true, force: true }) : undefined,
    ]);
  }
}

const validateWorkerTriggers = workerStep(validateWorkerTriggersUntimed);

async function validateWorkerTriggersUntimed(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<void> {
  await runWithAdaptiveRetry(
    `Validating triggers for ${context.workerName}`,
    options,
    throttle,
    async () => {
      await runWorkerTriggersCommand(context, options, true);
    }
  );
}

const applyWorkerTriggers = workerStep(applyWorkerTriggersUntimed);

async function applyWorkerTriggersUntimed(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<void> {
  await runWithAdaptiveRetry(`Applying triggers for ${context.workerName}`, options, throttle, () =>
    runAuthorizedWorkerMutation(context, options, throttle, () =>
      runWorkerTriggersCommand(context, options, false)
    )
  );
}

function normalizeCronTriggerSet(crons: readonly string[], errorCode: string): string[] {
  const normalized = [...crons].sort();
  if (
    normalized.some(
      (cron) => typeof cron !== 'string' || cron.length === 0 || cron.trim() !== cron
    ) ||
    new Set(normalized).size !== normalized.length
  ) {
    throw new Error(errorCode);
  }
  return normalized;
}

function cronTriggerSetsMatch(expected: readonly string[], actual: readonly string[]): boolean {
  return (
    expected.length === actual.length && expected.every((cron, index) => cron === actual[index])
  );
}

/**
 * Verify provider-side Cron Triggers for already deployed Workers and repair an exact mismatch from
 * the managed Wrangler config. This is deliberately separate from Worker traffic deployment so an
 * interrupted initial handoff can resume without uploading or promoting code again.
 */
export async function reconcileWorkerCronTriggers(
  options: DeployOptions,
  components: readonly WorkerComponent[]
): Promise<void> {
  if (options.dryRun) {
    options.onProgress?.('  [DRY RUN] Would verify and reconcile Worker Cron Triggers');
    return;
  }

  const throttle = makeThrottle({ ...options, concurrency: 1 });
  const readProviderCrons =
    options.readWorkerCronTriggers ??
    ((workerName: string, accountId?: string) =>
      listWorkerCronTriggers({ workerName, ...(accountId ? { accountId } : {}) }));

  for (const component of components) {
    const context = await getWorkerDeploymentContext(component, options);
    if (isDeployResult(context)) {
      throw new Error(
        `worker_cron_reconciliation_context_unavailable:${component}:${context.error ?? 'unknown'}`
      );
    }
    const configPath = resolve(context.packageDir, options.configFile ?? 'wrangler.toml');
    const expected = normalizeCronTriggerSet(
      parseWranglerToml(await readFile(configPath, 'utf8'), options.env).crons,
      `worker_cron_config_invalid:${component}`
    );
    // An omitted `triggers.crons` property intentionally leaves existing provider state untouched.
    if (expected.length === 0) continue;

    const actual = normalizeCronTriggerSet(
      await readProviderCrons(context.workerName, options.cloudflareAccountId),
      `worker_cron_provider_response_invalid:${component}`
    );
    if (cronTriggerSetsMatch(expected, actual)) {
      options.onProgress?.(`  ✓ ${context.workerName} Cron Triggers verified`);
      continue;
    }

    options.onProgress?.(
      `  ⏳ ${context.workerName} Cron Triggers are missing or stale; reapplying managed triggers...`
    );
    await applyWorkerTriggers(context, options, throttle);

    let verified = false;
    for (let attempt = 1; attempt <= 4; attempt++) {
      const readback = normalizeCronTriggerSet(
        await readProviderCrons(context.workerName, options.cloudflareAccountId),
        `worker_cron_provider_response_invalid:${component}`
      );
      if (cronTriggerSetsMatch(expected, readback)) {
        verified = true;
        break;
      }
      if (attempt < 4 && process.env.NODE_ENV !== 'test') {
        await sleepForDeployment(options, Math.min(500 * 2 ** (attempt - 1), 2_000));
      }
    }
    if (!verified) throw new Error(`worker_cron_reconciliation_failed:${component}`);
    options.onProgress?.(`  ✓ ${context.workerName} Cron Triggers reapplied and verified`);
  }
}

const deployWorkerTraffic = workerStep(deployWorkerTrafficUntimed);

async function deployWorkerTrafficUntimed(
  context: WorkerDeploymentContext,
  trafficSpecs: readonly string[],
  options: DeployOptions,
  throttle: DeploymentThrottle,
  label = `Promoting ${context.workerName} version`
): Promise<DeployResult> {
  let trafficCommitted = false;
  const promotedVersionId = trafficSpecs.length === 1 ? trafficSpecs[0].split('@')[0] : undefined;
  try {
    const traffic = parseTrafficSpecs(trafficSpecs);
    await runWithAdaptiveRetry(label, options, throttle, () =>
      runAuthorizedWorkerMutation(context, options, throttle, () =>
        createWorkerDeploymentReconciled(context.workerName, traffic, options)
      )
    );
    trafficCommitted = true;
    if (promotedVersionId) {
      await options.workerScriptOwnership?.checkpointCommittedVersion(
        context.workerName,
        promotedVersionId
      );
    }
    const cloudflareScriptTag = await options.workerScriptOwnership?.captureAfterMutation(
      context.workerName
    );
    options.onProgress?.(`  ✓ ${context.workerName} traffic updated successfully`);
    return {
      component: context.component,
      workerName: context.workerName,
      success: true,
      deployedAt: new Date().toISOString(),
      version: context.packageVersion,
      cloudflareVersionId: promotedVersionId,
      cloudflareScriptTag,
      duration: Date.now() - context.startedAt,
    };
  } catch (error) {
    return {
      ...deploymentFailure(context, error),
      ...(trafficCommitted || error instanceof DeployConfigLockProofLostAfterMutationError
        ? {
            trafficCommitted: true,
            deployedAt: new Date().toISOString(),
            cloudflareVersionId: promotedVersionId,
          }
        : {}),
    };
  }
}

const promoteWorkerVersion = workerStep(promoteWorkerVersionUntimed);

async function promoteWorkerVersionUntimed(
  context: WorkerDeploymentContext,
  cloudflareVersionId: string,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<DeployResult> {
  try {
    await validateWorkerTriggers(context, options, throttle);
  } catch (error) {
    return deploymentFailure(context, error);
  }

  const trafficResult = await deployWorkerTraffic(
    context,
    [`${cloudflareVersionId}@100%`],
    options,
    throttle
  );
  if (!trafficResult.success) {
    return trafficResult;
  }

  try {
    await applyWorkerTriggers(context, options, throttle);
    options.onProgress?.(`  ✓ ${context.workerName} promoted successfully`);
    return trafficResult;
  } catch (error) {
    return {
      ...deploymentFailure(context, error),
      deployedAt: trafficResult.deployedAt,
      cloudflareVersionId,
      trafficCommitted: true,
      error: `Traffic committed, but trigger synchronization failed: ${sanitizeDeploymentErrorMessage(
        getErrorText(error)
      )}`,
    };
  }
}

function resolvePlannedComponents(
  enabledComponents: WorkerComponent[] | undefined,
  existingComponents: readonly WorkerComponent[] | undefined,
  dependencies: Record<WorkerComponent, readonly WorkerComponent[]> = WORKER_DEPLOYMENT_DEPENDENCIES
): WorkerComponent[] {
  const requested = new Set(enabledComponents ?? CORE_WORKER_COMPONENTS);
  if (!existingComponents) {
    return DEPLOYMENT_PRIORITY.filter((component) => requested.has(component));
  }

  const existing = new Set(existingComponents);
  const visited = new Set<WorkerComponent>();
  const visitMissingDependencies = (component: WorkerComponent): void => {
    if (visited.has(component)) {
      return;
    }
    visited.add(component);
    for (const dependency of dependencies[component]) {
      if (!existing.has(dependency) && !requested.has(dependency)) {
        requested.add(dependency);
      }
      // A stale/partial lock can contain a Worker while omitting one of its
      // transitive binding targets, so inspect every dependency either way.
      visitMissingDependencies(dependency);
    }
  };
  for (const component of [...requested]) {
    visitMissingDependencies(component);
  }
  return DEPLOYMENT_PRIORITY.filter((component) => requested.has(component));
}

/**
 * Relationship between the migration tags in a Worker's wrangler config and the migration tag
 * Cloudflare currently holds for the deployed script.
 * - none: the config has no Durable Object migrations
 * - pending: the deployed tag is missing or not the config's last tag, so `wrangler deploy` would
 *   apply migrations (this mirrors Wrangler's own getMigrationsToUpload decision)
 * - current: the deployed tag already is the config's last tag
 * - absent: the script does not exist remotely (the first-deploy path owns this case)
 * - unknown: the remote tag could not be determined
 */
export type DurableObjectMigrationStatus = 'none' | 'pending' | 'current' | 'absent' | 'unknown';

export function classifyDurableObjectMigrations(
  configTags: readonly string[],
  remote: WorkerMigrationState | undefined
): DurableObjectMigrationStatus {
  if (configTags.length === 0) return 'none';
  if (!remote) return 'unknown';
  if (!remote.exists) return 'absent';
  // No recorded tag, or a tag the config no longer lists, makes Wrangler apply every migration.
  return remote.migrationTag !== undefined &&
    configTags[configTags.length - 1] === remote.migrationTag
    ? 'current'
    : 'pending';
}

/**
 * Find direct-deployment Workers whose Durable Object migrations have not been applied yet.
 * An unreadable remote tag is reported as `unknown` and is NOT treated as pending: the old order
 * (every upload first, no remote mutation until all of them succeeded) is kept, and a missing
 * class then still fails loudly at upload time without having changed anything. Deploying early
 * on a guess would give up the "no mutation before every upload succeeded" property for releases
 * that need no migration at all.
 */
async function findComponentsWithPendingMigrations(
  components: readonly WorkerComponent[],
  contexts: ReadonlyMap<WorkerComponent, WorkerDeploymentContext>,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<WorkerComponent[]> {
  const candidates = components.filter(
    (component) => contexts.get(component)?.requiresDirectDeployment === true
  );
  const accountId = options.cloudflareAccountId ?? options.deploymentLease?.accountId;
  const readState =
    options.readWorkerMigrationState ??
    ((workerName: string, hintedAccountId?: string) =>
      readWorkerMigrationState({
        workerName,
        ...(hintedAccountId ? { accountId: hintedAccountId } : {}),
      }));
  const tool = candidates.length > 0 ? await resolveWorkerDeployTool(options) : 'wrangler';
  const statuses = await runBoundedPool(
    candidates,
    throttle,
    async (component): Promise<DurableObjectMigrationStatus> => {
      const context = contexts.get(component)!;
      try {
        const configTags = parseWranglerMigrationTags(
          await readFile(resolve(context.packageDir, options.configFile ?? 'wrangler.toml'), 'utf8')
        );
        if (configTags.length === 0) return 'none';
        const status = classifyDurableObjectMigrations(
          configTags,
          await readState(context.workerName, accountId)
        );
        // cf declares the classes instead of replaying tagged migrations, and a script it
        // deployed keeps no tag. The tag cannot tell whether a class is new, so the Worker that
        // owns the classes goes first.
        return tool === 'cf' && status === 'current' ? 'pending' : status;
      } catch (error) {
        options.onProgress?.(
          `Could not read the deployed Durable Object migration tag of ${context.workerName} ` +
            `(${sanitizeDeploymentErrorMessage(getErrorText(error))}); keeping the default deployment order.`
        );
        return 'unknown';
      }
    }
  );
  return candidates.filter((component) => statuses.get(component) === 'pending');
}

function resolveDeploymentStrategy(
  options: DeployOptions,
  components: readonly WorkerComponent[]
): 'direct' | 'staged' {
  const requested = options.deploymentStrategy ?? 'auto';
  if (requested === 'direct') {
    return 'direct';
  }
  const existing = new Set(options.existingComponents ?? []);
  const canStage =
    components.length > 0 && components.every((component) => existing.has(component));
  if (requested === 'staged' && !canStage) {
    options.onProgress?.(
      'Some selected Workers are not in the deployment lock; using direct deployment for first-deploy safety.'
    );
  }
  return canStage ? 'staged' : 'direct';
}

function makeSkippedResult(
  component: WorkerComponent,
  options: DeployOptions,
  message: string,
  context?: WorkerDeploymentContext
): DeployResult {
  return {
    component,
    workerName: context?.workerName ?? getWorkerName(options.env, component),
    success: false,
    error: message,
    version: context?.packageVersion,
    duration: context ? Date.now() - context.startedAt : 0,
  };
}

async function runBoundedPool<T>(
  components: readonly WorkerComponent[],
  throttle: DeploymentThrottle,
  task: (component: WorkerComponent) => Promise<T>
): Promise<Map<WorkerComponent, T>> {
  const pending = [...components];
  const active = new Map<
    WorkerComponent,
    Promise<
      | { component: WorkerComponent; status: 'fulfilled'; value: T }
      | { component: WorkerComponent; status: 'rejected'; reason: unknown }
    >
  >();
  const results = new Map<WorkerComponent, T>();
  let firstError: unknown;

  while (pending.length > 0 || active.size > 0) {
    while (
      firstError === undefined &&
      pending.length > 0 &&
      active.size < throttle.currentConcurrency
    ) {
      const component = pending.shift()!;
      active.set(
        component,
        task(component).then(
          (value) => ({ component, status: 'fulfilled' as const, value }),
          (reason: unknown) => ({ component, status: 'rejected' as const, reason })
        )
      );
    }
    if (active.size === 0) {
      break;
    }
    const settled = await Promise.race(active.values());
    active.delete(settled.component);
    if (settled.status === 'fulfilled') {
      results.set(settled.component, settled.value);
    } else if (firstError === undefined) {
      firstError = settled.reason;
      pending.length = 0;
    }
  }
  if (firstError !== undefined) {
    throw firstError instanceof Error ? firstError : new Error(getErrorText(firstError));
  }
  return results;
}

/**
 * Renew and verify the deployment lease of Workers that were direct-deployed before the staged
 * uploads. Returns a failed copy of the early result (the deployment itself is live, so
 * trafficCommitted stays true) for every Worker whose lease could not be verified.
 */
async function verifyEarlyDeploymentLeases(
  components: readonly WorkerComponent[],
  earlyResults: ReadonlyMap<WorkerComponent, DeployResult>,
  options: DeployOptions
): Promise<Map<WorkerComponent, DeployResult>> {
  const failures = new Map<WorkerComponent, DeployResult>();
  const session = options.deploymentLeaseSession;
  if (!session) return failures;
  for (const component of components) {
    const held = session.leases.get(component);
    if (!held) continue;
    try {
      held.lease = await session.coordinator.renew(held.lease);
      await session.coordinator.assertCurrent(held.lease);
    } catch (error) {
      failures.set(component, {
        ...earlyResults.get(component)!,
        success: false,
        trafficCommitted: true,
        error: `Deployment lease for ${held.context.workerName} could not be verified after its Durable Object migration deployment; no version was promoted: ${sanitizeDeploymentErrorMessage(getErrorText(error))}`,
      });
    }
  }
  return failures;
}

async function runDependencyScheduler(
  components: readonly WorkerComponent[],
  options: DeployOptions,
  throttle: DeploymentThrottle,
  task: (component: WorkerComponent) => Promise<DeployResult>,
  schedulerOptions: {
    stopOnFailure?: boolean;
    /**
     * Results that are already final (e.g. a Worker direct-deployed before the staged uploads).
     * They are never scheduled again and are kept in the returned map even if the scheduler
     * halts, while dependants still see them as completed for dependency gating.
     */
    initialResults?: ReadonlyMap<WorkerComponent, DeployResult>;
  } = {}
): Promise<Map<WorkerComponent, DeployResult>> {
  const selected = new Set(components);
  const results = new Map<WorkerComponent, DeployResult>(schedulerOptions.initialResults);
  const pending = new Set(components.filter((component) => !results.has(component)));
  const active = new Map<
    WorkerComponent,
    Promise<{ component: WorkerComponent; result: DeployResult }>
  >();
  let halted = false;
  let haltReason = 'Skipped because another staged promotion failed';

  while (pending.size > 0 || active.size > 0) {
    if (halted) {
      for (const component of pending) {
        const result = makeSkippedResult(component, options, haltReason);
        results.set(component, result);
        options.onError?.(component, new Error(result.error));
      }
      pending.clear();
    }

    for (const component of [...pending]) {
      const failedDependency = (options.workerDeploymentDependencies ??
        WORKER_DEPLOYMENT_DEPENDENCIES)[component]
        .filter((dependency) => selected.has(dependency))
        .find((dependency) => results.get(dependency)?.success === false);
      if (failedDependency) {
        const result = makeSkippedResult(
          component,
          options,
          `Skipped because dependency ${failedDependency} failed`
        );
        pending.delete(component);
        results.set(component, result);
        options.onError?.(component, new Error(result.error));
      }
    }

    while (active.size < throttle.currentConcurrency) {
      const ready = [...pending].find((component) =>
        (options.workerDeploymentDependencies ?? WORKER_DEPLOYMENT_DEPENDENCIES)[component]
          .filter((dependency) => selected.has(dependency))
          .every((dependency) => results.get(dependency)?.success === true)
      );
      if (!ready) {
        break;
      }
      pending.delete(ready);
      active.set(
        ready,
        task(ready).then(
          (result) => ({ component: ready, result }),
          (error: unknown) => ({
            component: ready,
            result: makeSkippedResult(
              ready,
              options,
              `Unexpected deployment error: ${sanitizeDeploymentErrorMessage(getErrorText(error))}`
            ),
          })
        )
      );
    }

    if (active.size === 0) {
      for (const component of pending) {
        const result = makeSkippedResult(
          component,
          options,
          'Skipped because the deployment dependency graph could not make progress'
        );
        results.set(component, result);
        options.onError?.(component, new Error(result.error));
      }
      pending.clear();
      break;
    }

    const settled = await Promise.race(active.values());
    active.delete(settled.component);
    results.set(settled.component, settled.result);
    if (!settled.result.success) {
      options.onError?.(settled.component, new Error(settled.result.error));
      if (isLocalDiskExhaustionError(settled.result.error)) {
        halted = true;
        haltReason =
          'Skipped because Worker deployment stopped after local disk space was exhausted';
      } else if (schedulerOptions.stopOnFailure) {
        halted = true;
      }
    }
  }
  return results;
}

async function runSingleWorkerWithDeploymentLease<T>(
  component: WorkerComponent,
  options: DeployOptions,
  operation: () => Promise<T>,
  succeeded: (result: T) => boolean
): Promise<T> {
  const existingSession = options.deploymentLeaseSession;
  if (options.dryRun) return operation();
  if (!existingSession) {
    options.onProgress?.('Checking local disk space before Worker deployment...');
    await assertLocalDeploymentCapacity({
      rootDir: options.rootDir,
      phase: 'Worker deployment',
      minimumFreeBytes: MINIMUM_WORKER_DEPLOY_FREE_BYTES,
      readAvailableBytes: options.readAvailableDiskBytes,
    });
  }
  await assertDeployConfigLockProof(options);
  if (existingSession) {
    if (!options.workerScriptOwnership) {
      throw new Error(`worker_script_ownership_guard_missing:${component}`);
    }
    return operation();
  }
  await options.beforeWorkerMutations?.();
  await assertDeployConfigLockProof(options);
  await ensureWorkerScriptOwnershipGuard(options, [
    { component, workerName: getWorkerName(options.env, component) },
  ]);
  if (!options.deploymentLease) {
    return operation();
  }
  const context = await getWorkerDeploymentContext(component, options);
  if (isDeployResult(context)) return operation();
  const throttle = makeThrottle({ ...options, concurrency: 1 });
  const session = await createWorkerDeploymentLeaseSession(
    options,
    [component],
    new Map([[component, context]]),
    throttle
  );
  if (!session) return operation();
  options.deploymentLeaseSession = session;
  let success = false;
  try {
    const result = await operation();
    success = succeeded(result);
    return result;
  } finally {
    options.deploymentLeaseSession = undefined;
    await closeWorkerDeploymentLeaseSession(session, success);
  }
}

/** Deploy a single worker with adaptive retry and optional staged promotion. */
async function deployWorkerWithoutLease(
  component: WorkerComponent,
  options: DeployOptions
): Promise<DeployResult> {
  const context = await getWorkerDeploymentContext(component, options);
  if (isDeployResult(context)) {
    return context;
  }
  const strategy = resolveDeploymentStrategy(options, [component]);
  if (options.dryRun) {
    const effectiveStrategy = context.requiresDirectDeployment ? 'direct' : strategy;
    options.onProgress?.(`Deploying ${context.workerName}...`);
    options.onProgress?.(
      `  [DRY RUN] Would ${effectiveStrategy === 'staged' ? 'upload and promote' : 'deploy'} ${component} with --env ${options.env}`
    );
    return {
      component,
      workerName: context.workerName,
      success: true,
      deployedAt: new Date().toISOString(),
      version: context.packageVersion,
      duration: Date.now() - context.startedAt,
    };
  }

  const throttle = makeThrottle(options);
  if (strategy === 'direct' || context.requiresDirectDeployment) {
    if (strategy === 'staged' && context.requiresDirectDeployment) {
      options.onProgress?.(
        `${context.workerName} contains Durable Object migrations; using direct deploy.`
      );
    }
    return deployWorkerDirect(context, options, throttle);
  }
  const prepared = await uploadWorkerVersion(context, options, throttle);
  if (!prepared.success || !prepared.cloudflareVersionId) {
    return prepared;
  }
  return promoteWorkerVersion(context, prepared.cloudflareVersionId, options, throttle);
}

export async function deployWorker(
  component: WorkerComponent,
  options: DeployOptions
): Promise<DeployResult> {
  // Input validation is read-only and should remain observable even when no ownership lock exists.
  if (!isValidEnv(options.env)) {
    return deployWorkerWithoutLease(component, options);
  }
  if (isValidComponent(component)) {
    const context = await getWorkerDeploymentContext(component, options);
    if (isDeployResult(context)) return context;
    await assertDeployConfigLockProof(options);
    await assertRequiredWorkerSecrets(options, [component]);
    await assertExternalIdpCallersReady(options, [component], makeThrottle(options));
  }
  return runSingleWorkerWithDeploymentLease(
    component,
    options,
    () => deployWorkerWithoutLease(component, options),
    (result) => result.success
  );
}

export interface GradualDeployOptions {
  /** Strictly increasing percentages; the final stage must be 100. */
  stages: readonly number[];
  stabilizationDelayMs?: number;
  stageWaitMs?: number;
  healthCheck?: (stage: number) => Promise<{ success: boolean; error?: string }>;
}

interface WranglerDeploymentListItem {
  id?: string;
  created_on?: string;
  versions?: Array<{ version_id?: string; percentage?: number }>;
}

interface WorkerTrafficSnapshot {
  deploymentId?: string;
  specs: string[];
}

interface HeldWorkerDeploymentLease {
  context: WorkerDeploymentContext;
  baseline: WorkerTrafficSnapshot;
  sourceAbsent: boolean;
  lease: SetupWorkerDeploymentLease;
}

interface WorkerDeploymentLeaseSession {
  coordinator: WorkerDeploymentLeaseCoordinator;
  leases: Map<WorkerComponent, HeldWorkerDeploymentLease>;
}

export interface WorkerDeploymentLeaseCoordinator {
  acquire(input: {
    workerScriptName: string;
    expectedSourceVersionId: string;
  }): Promise<SetupWorkerDeploymentLease>;
  renew(lease: SetupWorkerDeploymentLease): Promise<SetupWorkerDeploymentLease>;
  assertCurrent(lease: SetupWorkerDeploymentLease): Promise<void>;
  markMutationStarted(
    lease: SetupWorkerDeploymentLease,
    previousDeploymentId?: string
  ): Promise<SetupWorkerDeploymentLease>;
  release(lease: SetupWorkerDeploymentLease): Promise<WorkerDeploymentLeaseReleaseResult | void>;
  complete(success: boolean, errorCode?: string): Promise<void>;
}

function normalizeTrafficSpecs(specs: readonly string[]): string[] {
  return specs
    .map((spec) => {
      const match = spec.match(/^(.+)@(\d+(?:\.\d+)?)%$/);
      return match ? `${match[1]}@${Number(match[2])}%` : spec;
    })
    .sort();
}

function trafficSpecsEqual(left: readonly string[], right: readonly string[]): boolean {
  return (
    JSON.stringify(normalizeTrafficSpecs(left)) === JSON.stringify(normalizeTrafficSpecs(right))
  );
}

function getTrafficVersionIds(specs: readonly string[]): Set<string> {
  return new Set(specs.map((spec) => spec.split('@')[0]));
}

const assertWorkerTrafficUnchanged = workerStep(assertWorkerTrafficUnchangedUntimed);

async function assertWorkerTrafficUnchangedUntimed(
  context: WorkerDeploymentContext,
  expected: WorkerTrafficSnapshot,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<void> {
  const current = await readWorkerTrafficSnapshot(context, options, throttle);
  if (!trafficSpecsEqual(current.specs, expected.specs)) {
    throw new Error(
      `Concurrent deployment detected for ${context.workerName}; expected ${expected.specs.join(', ')}, found ${current.specs.join(', ')}`
    );
  }
}

const assertWorkerTrafficOwnedForRollback = workerStep(assertWorkerTrafficOwnedForRollbackUntimed);

async function assertWorkerTrafficOwnedForRollbackUntimed(
  context: WorkerDeploymentContext,
  baseline: WorkerTrafficSnapshot,
  newVersionId: string,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<void> {
  const current = await readWorkerTrafficSnapshot(context, options, throttle);
  const allowed = getTrafficVersionIds([...baseline.specs, `${newVersionId}@100%`]);
  const unexpected = [...getTrafficVersionIds(current.specs)].filter(
    (versionId) => !allowed.has(versionId)
  );
  if (unexpected.length > 0) {
    throw new Error(
      `Concurrent deployment detected for ${context.workerName}; rollback skipped to avoid overwriting version(s) ${unexpected.join(', ')}`
    );
  }
}

const readWorkerTrafficSnapshot = workerStep(readWorkerTrafficSnapshotUntimed);

async function readWorkerTrafficSnapshotUntimed(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<WorkerTrafficSnapshot> {
  const deployments = (await runWithAdaptiveRetry(
    `Reading current deployment for ${context.workerName}`,
    options,
    throttle,
    () => callWorkerApi(options, (call) => listWorkerDeployments(context.workerName, call))
  )) as WranglerDeploymentListItem[];
  const activeDeployment = deployments.at(-1);
  const activeVersions = (activeDeployment?.versions ?? []).filter(
    (version) =>
      typeof version.version_id === 'string' &&
      typeof version.percentage === 'number' &&
      version.percentage > 0
  );
  if (activeVersions.length === 0) {
    throw new Error(`No active baseline deployment found for ${context.workerName}`);
  }
  const totalPercentage = activeVersions.reduce(
    (total, version) => total + (version.percentage ?? 0),
    0
  );
  if (Math.abs(totalPercentage - 100) > 0.001) {
    throw new Error(
      `Active deployment traffic for ${context.workerName} totals ${totalPercentage}%, not 100%`
    );
  }
  return {
    deploymentId: activeDeployment?.id,
    specs: activeVersions.map((version) => `${version.version_id}@${version.percentage}%`),
  };
}

/**
 * Run a Cloudflare read or trigger mutation against a Worker whose upload just committed but whose
 * readback still answered "does not exist". The same propagation lag can hit `deployments list`
 * and `triggers deploy` (both read the Worker first), so a not-found answer is waited out with a
 * bounded backoff instead of failing the recovery. Any other error propagates unchanged.
 */
/** How long a freshly uploaded Worker may take to become readable before recovery gives up. */
const FRESH_WORKER_VISIBILITY_BUDGET_MS = 90_000;
const FRESH_WORKER_VISIBILITY_MAX_WAIT_MS = 15_000;

async function retryWhileFreshWorkerInvisible<T>(
  workerName: string,
  options: DeployOptions,
  operation: () => Promise<T>
): Promise<T> {
  // The wait is bounded by time, not by the deployment retry count: a 1 s retry budget sized for
  // transient command failures is far too short for Cloudflare to publish a brand-new Worker.
  const baseDelayMs = Math.max(1000, options.retryDelayMs ?? 1000);
  const startedAt = Date.now();
  let waitedMs = 0;
  for (let attempt = 1; ; attempt++) {
    try {
      return await operation();
    } catch (error) {
      if (!isFreshWorkerNotYetVisibleError(error)) {
        throw error;
      }
      const delayMs = Math.min(
        FRESH_WORKER_VISIBILITY_MAX_WAIT_MS,
        baseDelayMs * 2 ** (attempt - 1)
      );
      // The budget covers wall-clock time: the reads themselves (with their own retries) count,
      // not only the sleeps between them. The sleep total also counts on its own so that a test
      // with an instant sleep still ends.
      const spentMs = Math.max(waitedMs, Date.now() - startedAt);
      if (spentMs + delayMs > FRESH_WORKER_VISIBILITY_BUDGET_MS) {
        throw error;
      }
      waitedMs += delayMs;
      options.onProgress?.(
        `  ⏳ ${workerName} is uploaded but not yet visible; waiting ${(delayMs / 1000).toFixed(1)}s...`
      );
      await sleepForDeployment(options, delayMs);
    }
  }
}

/** The single active Version at 100% from `wrangler deployments list --json` output. */
function parseActiveVersionFromDeploymentList(workerName: string, listed: unknown[]): string {
  const deployments = listed as WranglerDeploymentListItem[];
  const activeDeployment = deployments.at(-1);
  const activeVersions = (activeDeployment?.versions ?? []).filter(
    (version) =>
      typeof version.version_id === 'string' &&
      typeof version.percentage === 'number' &&
      version.percentage > 0
  );
  if (activeVersions.length === 0) {
    throw new Error(`No active baseline deployment found for ${workerName}`);
  }
  if (activeVersions.length !== 1 || Math.abs((activeVersions[0].percentage ?? 0) - 100) > 0.001) {
    throw new Error(
      `Deployment lease for ${workerName} requires one active source version at 100%; found ${activeVersions
        .map((version) => `${version.version_id}@${version.percentage}%`)
        .join(', ')}`
    );
  }
  return activeVersions[0].version_id as string;
}

function sourceVersionFromSnapshot(workerName: string, snapshot: WorkerTrafficSnapshot): string {
  if (snapshot.specs.length !== 1 || !snapshot.specs[0].endsWith('@100%')) {
    throw new Error(
      `Deployment lease for ${workerName} requires one active source version at 100%; found ${snapshot.specs.join(', ')}`
    );
  }
  const versionId = snapshot.specs[0].split('@')[0];
  if (!versionId) throw new Error(`No active source version found for ${workerName}`);
  return versionId;
}

async function createWorkerDeploymentLeaseSession(
  options: DeployOptions,
  components: readonly WorkerComponent[],
  contexts: ReadonlyMap<WorkerComponent, WorkerDeploymentContext>,
  throttle: DeploymentThrottle
): Promise<WorkerDeploymentLeaseSession | undefined> {
  if (options.dryRun) return undefined;
  const config = options.deploymentLease;
  const existing = new Set(options.existingComponents ?? []);
  const leasedComponents = components
    .filter(
      (component) =>
        contexts.has(component) && (existing.has(component) || config?.required === true)
    )
    .sort((left, right) =>
      contexts.get(left)!.workerName.localeCompare(contexts.get(right)!.workerName)
    );
  if (leasedComponents.length === 0) return undefined;
  if (!config) {
    return undefined;
  }

  const coordinator =
    config.coordinator ??
    new SetupWorkerDeploymentLeaseCoordinator({
      databaseId: config.controlDatabaseId,
      environmentId: config.environmentId,
      actorId: config.actorId,
      accountId: config.accountId,
      ttlSeconds: 900,
    });
  const session: WorkerDeploymentLeaseSession = { coordinator, leases: new Map() };
  try {
    for (const component of leasedComponents) {
      const context = contexts.get(component)!;
      const sourceAbsent = !existing.has(component);
      const baseline = sourceAbsent
        ? { specs: ['__absent__@100%'] }
        : await readWorkerTrafficSnapshot(context, options, throttle);
      const lease = await coordinator.acquire({
        workerScriptName: context.workerName,
        expectedSourceVersionId: sourceAbsent
          ? '__absent__'
          : sourceVersionFromSnapshot(context.workerName, baseline),
      });
      session.leases.set(component, { context, baseline, sourceAbsent, lease });
      options.onProgress?.(`  ✓ Deployment lease acquired for ${context.workerName}`);
    }
    return session;
  } catch (error) {
    for (const held of [...session.leases.values()].reverse()) {
      await coordinator.release(held.lease).catch(() => undefined);
    }
    await coordinator.complete(false, 'deployment_lease_acquire_failed').catch(() => undefined);
    throw error;
  }
}

/**
 * Release every held lease and complete the session.
 *
 * A lease already taken over by another operation (expired, then acquired elsewhere) is a failed
 * release for every caller by default: the session is completed as failed and this throws, so a
 * caller that only needs "did it work" cannot mistake a lost lease for success. Only `deployAll`
 * opts in with `reportTakeover`: it must still return the results of Workers that are already
 * live, so the taken-over components are returned (session completed as
 * `deployment_lease_lost`) and the caller folds them into its summary.
 */
async function closeWorkerDeploymentLeaseSession(
  session: WorkerDeploymentLeaseSession | undefined,
  success: boolean,
  closeOptions: { reportTakeover?: boolean } = {}
): Promise<WorkerComponent[]> {
  if (!session) return [];
  let releaseFailed = false;
  const takenOver: WorkerComponent[] = [];
  for (const [component, held] of [...session.leases.entries()].reverse()) {
    try {
      if ((await session.coordinator.release(held.lease)) === 'taken_over') {
        if (closeOptions.reportTakeover) takenOver.push(component);
        else releaseFailed = true;
      }
    } catch {
      releaseFailed = true;
    }
  }
  if (releaseFailed) {
    await session.coordinator
      .complete(false, 'deployment_lease_release_failed')
      .catch(() => undefined);
    throw new Error('worker_deployment_lease_release_failed');
  }
  if (takenOver.length > 0) {
    // Our hold already expired and another operation owns the lease, so there is nothing left
    // to release. Record the failure but do not throw (reportTakeover callers only).
    await session.coordinator.complete(false, 'deployment_lease_lost').catch(() => undefined);
    return takenOver;
  }
  await session.coordinator.complete(success, success ? undefined : 'worker_deployment_failed');
  return takenOver;
}

const authorizeWorkerMutation = workerStep(authorizeWorkerMutationUntimed);

async function authorizeWorkerMutationUntimed(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  throttle: DeploymentThrottle
): Promise<void> {
  const session = options.deploymentLeaseSession;
  const held = session?.leases.get(context.component);
  if (!session || !held) {
    if (
      options.deploymentLease?.required &&
      new Set(options.existingComponents ?? []).has(context.component)
    ) {
      throw new Error(`worker_deployment_lease_missing:${context.workerName}`);
    }
    return;
  }

  held.lease = await session.coordinator.renew(held.lease);
  if (!held.lease.mutationStarted) {
    if (held.sourceAbsent) {
      if (
        await cloudflareWorkerHasActiveDeployment(
          context.workerName,
          context.packageDir,
          options,
          throttle
        )
      ) {
        throw new Error(`Concurrent deployment created ${context.workerName} before mutation`);
      }
    } else {
      const current = await readWorkerTrafficSnapshot(context, options, throttle);
      if (
        current.deploymentId !== held.baseline.deploymentId ||
        !trafficSpecsEqual(current.specs, held.baseline.specs)
      ) {
        throw new Error(`Concurrent deployment detected for ${context.workerName} before mutation`);
      }
    }
    held.lease = await session.coordinator.markMutationStarted(
      held.lease,
      held.baseline.deploymentId
    );
  } else {
    await session.coordinator.assertCurrent(held.lease);
  }
}

async function runAuthorizedWorkerMutation<T>(
  context: WorkerDeploymentContext,
  options: DeployOptions,
  throttle: DeploymentThrottle,
  mutation: () => Promise<T>
): Promise<T> {
  await authorizeWorkerMutation(context, options, throttle);
  const session = options.deploymentLeaseSession;
  const held = session?.leases.get(context.component);
  const coordinator = held ? session!.coordinator : undefined;
  let renewal: Promise<void> = Promise.resolve();
  let renewalError: unknown;
  const timer = held
    ? setInterval(() => {
        renewal = renewal.then(async () => {
          if (renewalError) return;
          try {
            held.lease = await coordinator!.renew(held.lease);
          } catch (error) {
            renewalError = error;
          }
        });
      }, 240_000)
    : undefined;
  timer?.unref();
  let result: T | undefined;
  let mutationError: unknown;
  try {
    // Revalidate the exact lock inode/token immediately before every provider mutation. The
    // capability is not caller-constructible and fails after release or cross-env reuse.
    await assertDeployConfigLockProof(options);
    // A Worker name is mutable account namespace, not ownership proof. Re-read the immutable
    // Cloudflare script tag at the last possible point before every provider mutation.
    await options.workerScriptOwnership?.assertBeforeMutation(context.workerName);
    result = await mutation();
    await assertDeployConfigLockProofAfterMutation(options);
  } catch (error) {
    mutationError = error;
  }
  if (timer) clearInterval(timer);
  await renewal;
  let currentLeaseError: unknown;
  if (held) {
    try {
      await coordinator!.assertCurrent(held.lease);
    } catch (error) {
      currentLeaseError = error;
    }
  }
  // Preserve a post-mutation capability failure even when lease readback also fails. Otherwise a
  // transient lease error could mask committed traffic and let the adaptive retry replay it.
  if (mutationError) {
    throw mutationError instanceof Error ? mutationError : new Error(getErrorText(mutationError));
  }
  if (renewalError) {
    throw renewalError instanceof Error ? renewalError : new Error(getErrorText(renewalError));
  }
  if (currentLeaseError) {
    throw currentLeaseError instanceof Error
      ? currentLeaseError
      : new Error(getErrorText(currentLeaseError));
  }
  return result as T;
}

function validateGradualStages(stages: readonly number[]): void {
  if (
    stages.length === 0 ||
    stages.at(-1) !== 100 ||
    stages.some(
      (stage, index) =>
        !Number.isInteger(stage) ||
        stage < 1 ||
        stage > 100 ||
        (index > 0 && stage <= stages[index - 1])
    )
  ) {
    throw new Error(
      'Gradual stages must be strictly increasing integers from 1 to 100 ending at 100'
    );
  }
}

/**
 * Roll out one existing Worker by exact Cloudflare Version IDs.
 * First deployments fall back to a direct deployment because there is no old
 * version with which to split traffic.
 */
async function deployWorkerGraduallyWithoutLease(
  component: WorkerComponent,
  options: DeployOptions,
  gradual: GradualDeployOptions
): Promise<DeployResult> {
  const context = await getWorkerDeploymentContext(component, options);
  if (isDeployResult(context)) {
    return context;
  }
  try {
    validateGradualStages(gradual.stages);
  } catch (error) {
    return deploymentFailure(context, error);
  }

  const throttle = makeThrottle({ ...options, concurrency: 1 });
  if (options.dryRun) {
    options.onProgress?.(
      `  [DRY RUN] Would roll out ${component} at ${gradual.stages.join('%, ')}%`
    );
    return {
      component,
      workerName: context.workerName,
      success: true,
      deployedAt: new Date().toISOString(),
      version: context.packageVersion,
      duration: Date.now() - context.startedAt,
    };
  }

  let remoteExists: boolean;
  try {
    remoteExists = await cloudflareWorkerHasActiveDeployment(
      context.workerName,
      context.packageDir,
      options,
      throttle
    );
  } catch (error) {
    return deploymentFailure(context, error);
  }
  if (!remoteExists || context.requiresDirectDeployment) {
    options.onProgress?.(
      context.requiresDirectDeployment
        ? `${context.workerName} contains Durable Object migrations; using direct deploy.`
        : `${context.workerName} has no recorded deployment; gradual traffic splitting is unavailable, using direct deploy.`
    );
    return deployWorkerDirect(context, options, throttle);
  }

  let baseline: WorkerTrafficSnapshot;
  try {
    baseline = await readWorkerTrafficSnapshot(context, options, throttle);
    if (baseline.specs.length !== 1 || !baseline.specs[0].endsWith('@100%')) {
      throw new Error(
        `Gradual rollout requires exactly one active baseline version at 100%; found ${baseline.specs.join(', ')}`
      );
    }
  } catch (error) {
    return deploymentFailure(context, error);
  }

  const prepared = await uploadWorkerVersion(context, options, throttle);
  if (!prepared.success || !prepared.cloudflareVersionId) {
    return prepared;
  }
  const newVersionId = prepared.cloudflareVersionId;
  const oldVersionId = baseline.specs[0].split('@')[0];

  try {
    await validateWorkerTriggers(context, options, throttle);
    await assertWorkerTrafficUnchanged(context, baseline, options, throttle);
  } catch (error) {
    return deploymentFailure(context, error);
  }

  let trafficCommitted = false;
  try {
    for (const [index, stage] of gradual.stages.entries()) {
      const specs =
        stage === 100
          ? [`${newVersionId}@100%`]
          : [`${oldVersionId}@${100 - stage}%`, `${newVersionId}@${stage}%`];
      const trafficResult = await deployWorkerTraffic(
        context,
        specs,
        options,
        throttle,
        `Rolling out ${context.workerName} at ${stage}%`
      );
      if (!trafficResult.success) {
        if (trafficResult.trafficCommitted) {
          return {
            ...trafficResult,
            cloudflareVersionId: newVersionId,
            trafficCommitted: true,
            error: `${trafficResult.error || `Traffic update failed at ${stage}%`}; rollback skipped because the deploy-config lock was lost after the provider mutation`,
          };
        }
        throw new Error(trafficResult.error || `Traffic update failed at ${stage}%`);
      }
      options.onProgress?.(`  ✓ ${context.workerName}: ${stage}% traffic on new version`);

      const stabilizationDelayMs = Math.max(0, gradual.stabilizationDelayMs ?? 30_000);
      if (stabilizationDelayMs > 0) {
        await sleepForDeployment(options, stabilizationDelayMs);
      }
      if (gradual.healthCheck) {
        const health = await gradual.healthCheck(stage);
        if (!health.success) {
          throw new Error(
            `Health check failed at ${stage}%: ${health.error || 'unknown health error'}`
          );
        }
      }
      if (index < gradual.stages.length - 1) {
        const stageWaitMs = Math.max(0, gradual.stageWaitMs ?? 0);
        if (stageWaitMs > 0) {
          options.onProgress?.(
            `  ⏳ Waiting ${(stageWaitMs / 60_000).toFixed(1)} minute(s) before next stage...`
          );
          await sleepForDeployment(options, stageWaitMs);
        }
      }
    }

    // Code traffic is now healthy and committed. Trigger sync is deliberately
    // last because routes and cron triggers cannot be restored by a traffic rollback.
    trafficCommitted = true;
    await applyWorkerTriggers(context, options, throttle);
  } catch (error) {
    if (trafficCommitted) {
      return {
        ...deploymentFailure(context, error),
        deployedAt: new Date().toISOString(),
        cloudflareVersionId: newVersionId,
        trafficCommitted: true,
        error: `Traffic committed, but trigger synchronization failed: ${sanitizeDeploymentErrorMessage(
          getErrorText(error)
        )}`,
      };
    }

    options.onProgress?.(`  ⚠️ Rolling ${context.workerName} back to ${baseline.specs.join(', ')}`);
    const recoveryOptions: DeployOptions = { ...options, signal: undefined, concurrency: 1 };
    const recoveryThrottle = makeThrottle(recoveryOptions);
    try {
      await assertWorkerTrafficOwnedForRollback(
        context,
        baseline,
        newVersionId,
        recoveryOptions,
        recoveryThrottle
      );
      const rollback = await deployWorkerTraffic(
        context,
        baseline.specs,
        recoveryOptions,
        recoveryThrottle,
        `Rolling back ${context.workerName}`
      );
      if (!rollback.success) {
        throw new Error(rollback.error || 'unknown rollback error');
      }
    } catch (rollbackError) {
      return deploymentFailure(
        context,
        new Error(`${getErrorText(error)}; rollback also failed: ${getErrorText(rollbackError)}`)
      );
    }
    return deploymentFailure(context, error);
  }

  return {
    component,
    workerName: context.workerName,
    success: true,
    deployedAt: new Date().toISOString(),
    version: context.packageVersion,
    cloudflareVersionId: newVersionId,
    duration: Date.now() - context.startedAt,
  };
}

export async function deployWorkerGradually(
  component: WorkerComponent,
  options: DeployOptions,
  gradual: GradualDeployOptions
): Promise<DeployResult> {
  if (isValidComponent(component) && isValidEnv(options.env)) {
    const context = await getWorkerDeploymentContext(component, options);
    if (isDeployResult(context)) return context;
    await assertDeployConfigLockProof(options);
    await assertRequiredWorkerSecrets(options, [component]);
    await assertExternalIdpCallersReady(options, [component], makeThrottle(options));
  }
  return runSingleWorkerWithDeploymentLease(
    component,
    options,
    () => deployWorkerGraduallyWithoutLease(component, options, gradual),
    (result) => result.success
  );
}

/** Deploy multiple workers through the same dependency-aware bounded scheduler. */
export async function deployParallel(
  components: WorkerComponent[],
  options: DeployOptions
): Promise<DeployResult[]> {
  return (await deployAll(options, components)).results;
}

/**
 * The step name of one `deployAll` call. `update` deploys ar-control first and the rest after it,
 * so a call for a single Worker is named after that Worker to keep the two apart.
 */
export function deployAllPhaseName(
  options: Pick<DeployOptions, 'dryRun'>,
  enabledComponents?: readonly WorkerComponent[]
): string {
  const only = enabledComponents?.length === 1 ? enabledComponents[0] : undefined;
  if (options.dryRun) {
    return only ? `Planning ${only} deployment (dry run)` : 'Planning Worker deployment (dry run)';
  }
  return only ? `Deploying ${only}` : 'Deploying API Workers';
}

/**
 * Deploy all selected workers with a bounded dependency DAG. Timed as one step of the running
 * command, with each Worker's own time (see `phase-timings.ts`).
 */
export async function deployAll(
  options: DeployOptions,
  enabledComponents?: WorkerComponent[]
): Promise<DeploymentSummary> {
  const phase = beginPhase(deployAllPhaseName(options, enabledComponents));
  const clock: WorkerWorkClock = { totals: new Map(), running: new Map() };
  try {
    const summary = await workerWorkClock.run(clock, () =>
      deployAllUntimed(options, enabledComponents)
    );
    summary.workerWorkMs = Object.fromEntries(clock.totals);
    const timed = summary.results
      .map((result) => ({ result, ms: clock.totals.get(result.component) }))
      .filter((entry): entry is { result: DeployResult; ms: number } => entry.ms !== undefined)
      .sort((a, b) => b.ms - a.ms);
    if (timed.length > 0) {
      options.onProgress?.('Time per Worker, its own steps (slowest first):');
      for (const { result, ms } of timed) {
        options.onProgress?.(
          `  ${result.component}: ${formatDuration(ms)}${result.success ? '' : ' (failed)'}`
        );
      }
    }
    for (const result of summary.results) setWorkerTimingResult(result.component, result.success);
    phase.end(summary.failedCount > 0 ? 'failed' : 'ok');
    return summary;
  } catch (error) {
    phase.end('failed');
    throw error;
  }
}

async function deployAllUntimed(
  options: DeployOptions,
  enabledComponents?: WorkerComponent[]
): Promise<DeploymentSummary> {
  const startedAt = new Date().toISOString();
  const startTime = Date.now();
  const dependencies = effectiveWorkerDependencies(options);
  if (
    dependencies['ar-lib-core'].includes('ar-control') &&
    options.existingComponents === undefined &&
    !options.dryRun
  )
    throw new Error('log_archive_verified_worker_inventory_required');
  options = { ...options, workerDeploymentDependencies: dependencies };
  const components = resolvePlannedComponents(
    enabledComponents,
    options.existingComponents,
    dependencies
  );
  const existingComponents = new Set(options.existingComponents ?? []);
  if (!options.dryRun && components.length > 0) {
    options.onProgress?.('Checking local disk space before Worker deployment...');
    await assertLocalDeploymentCapacity({
      rootDir: options.rootDir,
      phase: 'Worker deployment',
      minimumFreeBytes: MINIMUM_WORKER_DEPLOY_FREE_BYTES,
      readAvailableBytes: options.readAvailableDiskBytes,
    });
  }
  if (
    !options.dryRun &&
    components.includes('ar-control') &&
    !existingComponents.has('ar-control')
  ) {
    const missingControlSecrets = getMissingRequiredDeploySecrets(
      options.secrets ?? {},
      ['ar-control'],
      { automaticProvisioning: options.automaticProvisioning ?? true }
    );
    if (missingControlSecrets.length > 0) {
      throw new Error(`control_plane_baseline_secrets_missing:${missingControlSecrets.join(',')}`);
    }
  }
  if (components.length > 0) {
    if (options.dryRun) await assertLogArchiveDeploymentState(options, components);
    else await assertRequiredWorkerSecrets(options, components);
  }
  await assertCfWorkerDeployInputs(options, components);
  const strategy = resolveDeploymentStrategy(options, components);
  const controlBootstrapConfig = initialControlBootstrapConfig(options, components, strategy);
  if (
    options.deferInitialControlSmokeBindingRestore &&
    (strategy !== 'direct' ||
      components.length !== 1 ||
      components[0] !== 'ar-control' ||
      options.existingComponents === undefined ||
      options.automaticProvisioning !== false ||
      !controlBootstrapConfig)
  ) {
    throw new Error('initial_control_bootstrap_only_contract_invalid');
  }
  const authBootstrapConfig = initialAuthBootstrapConfig(options, components, strategy);
  const bridgeBootstrapConfig = initialBridgeBootstrapConfig(options, components, strategy);
  const vcBootstrapConfig = initialVcBootstrapConfig(options, components, strategy);
  await assertCfBootstrapDeployInputs(options, {
    'ar-control': controlBootstrapConfig,
    'ar-auth': authBootstrapConfig,
    'ar-bridge': bridgeBootstrapConfig,
    'ar-vc': vcBootstrapConfig,
  });
  const throttle = makeThrottle(options);
  const callersBeforeBridge = await assertExternalIdpCallersReady(options, components, throttle);
  if (callersBeforeBridge.length > 0 && !bridgeBootstrapConfig) {
    options = { ...options, workerDeploymentDependencies: withBridgeAfterCallers(dependencies) };
    options.onProgress?.(
      `ar-bridge is deployed after ${callersBeforeBridge.join(', ')}, which must identify themselves to it.`
    );
  }

  options.onProgress?.('Starting Authrim deployment...\n');
  options.onProgress?.(`Environment: ${options.env}`);
  options.onProgress?.(`Workers: ${components.join(', ') || '(none)'}`);
  options.onProgress?.(
    `Strategy: ${strategy}; maximum concurrency: ${throttle.configuredConcurrency}\n`
  );

  if (!options.dryRun) {
    await assertDeployConfigLockProof(options);
    await options.beforeWorkerMutations?.();
    await assertDeployConfigLockProof(options);
    assertExternalIdpCallersRegenerated(options, callersBeforeBridge);
    await ensureWorkerScriptOwnershipGuard(
      options,
      components.map((component) => ({
        component,
        workerName: getWorkerName(options.env, component),
      }))
    );
  }

  const contexts = new Map<WorkerComponent, WorkerDeploymentContext>();
  const validationFailures = new Map<WorkerComponent, DeployResult>();
  for (const component of components) {
    const context = await getWorkerDeploymentContext(component, options);
    if (isDeployResult(context)) {
      validationFailures.set(component, context);
    } else {
      contexts.set(component, context);
    }
  }

  const existingLeaseSession = options.deploymentLeaseSession;
  const leaseSession =
    existingLeaseSession ??
    (await createWorkerDeploymentLeaseSession(options, components, contexts, throttle));
  const ownsLeaseSession = leaseSession !== undefined && existingLeaseSession === undefined;
  if (leaseSession) options.deploymentLeaseSession = leaseSession;
  let leaseSessionClosed = false;

  try {
    let resultMap: Map<WorkerComponent, DeployResult>;
    if (options.dryRun) {
      const dryRunEarlyDirect = new Set(
        strategy === 'staged' && validationFailures.size === 0
          ? await findComponentsWithPendingMigrations(components, contexts, options, throttle)
          : []
      );
      resultMap = await runDependencyScheduler(components, options, throttle, async (component) => {
        const failure = validationFailures.get(component);
        if (failure) {
          return failure;
        }
        const context = contexts.get(component)!;
        const effectiveStrategy = context.requiresDirectDeployment ? 'direct' : strategy;
        if (dryRunEarlyDirect.has(component)) {
          options.onProgress?.(
            `  [DRY RUN] Would deploy ${component} directly BEFORE uploading other Worker versions because it has pending Durable Object migrations`
          );
        } else {
          options.onProgress?.(
            `  [DRY RUN] Would ${effectiveStrategy === 'staged' ? 'upload and promote' : 'deploy'} ${component}`
          );
        }
        if (component === 'ar-management' && authBootstrapConfig) {
          options.onProgress?.(
            '  [DRY RUN] Would redeploy ar-auth with ACCOUNT_PROVISIONER after ar-management'
          );
        }
        if (component === 'ar-management' && bridgeBootstrapConfig) {
          options.onProgress?.(
            '  [DRY RUN] Would redeploy ar-bridge with EXTERNAL_IDP_ACCOUNT_PROVISIONER after ar-management'
          );
        }
        if (component === 'ar-management' && vcBootstrapConfig) {
          options.onProgress?.(
            '  [DRY RUN] Would redeploy ar-vc with ADMIN_CREDENTIAL_ELIGIBILITY after ar-management'
          );
        }
        return {
          component,
          workerName: context.workerName,
          success: true,
          deployedAt: new Date().toISOString(),
          version: context.packageVersion,
          duration: Date.now() - context.startedAt,
        };
      });
    } else if (strategy === 'staged') {
      const versionedComponents = components.filter(
        (component) =>
          !validationFailures.has(component) &&
          contexts.get(component)?.requiresDirectDeployment === false
      );
      // A direct-deployment Worker with pending Durable Object migrations must be deployed BEFORE
      // the versioned uploads. Dependants (e.g. ar-async binding a class of ar-lib-core through
      // script_name) cannot upload a version that binds a class the target script does not
      // implement yet (Cloudflare error 10061), and only the migration in `wrangler deploy` can
      // create it. Workers without pending migrations keep the later scheduler step, so a release
      // that needs no migration still mutates nothing until every upload has succeeded.
      // Rollback: like every direct deployment, this one is not rolled back if a later upload or
      // promotion fails. Adding a Durable Object class is additive, so the previous versions of
      // the other Workers keep running against the already migrated script; a failure is reported
      // per component and an update run resumes from the (now current) migration tag.
      const earlyDirectComponents =
        validationFailures.size === 0
          ? await findComponentsWithPendingMigrations(components, contexts, options, throttle)
          : [];
      const earlyResults = new Map<WorkerComponent, DeployResult>();
      if (earlyDirectComponents.length > 0) {
        options.onProgress?.(
          `Pending Durable Object migrations in ${earlyDirectComponents.join(', ')}; ` +
            'deploying them directly before uploading Worker versions that may bind the new classes.'
        );
        const earlyScheduled = await runDependencyScheduler(
          earlyDirectComponents,
          options,
          throttle,
          (component) => deployWorkerDirect(contexts.get(component)!, options, throttle),
          { stopOnFailure: true }
        );
        for (const [component, result] of earlyScheduled) earlyResults.set(component, result);
      }
      const earlyFailures = earlyDirectComponents.filter(
        (component) => earlyResults.get(component)?.success !== true
      );
      const prepared =
        earlyFailures.length > 0
          ? new Map<WorkerComponent, DeployResult>()
          : await runBoundedPool(versionedComponents, throttle, (component) =>
              uploadWorkerVersion(contexts.get(component)!, options, throttle)
            );
      const uploadFailed =
        validationFailures.size > 0 ||
        earlyFailures.length > 0 ||
        versionedComponents.some((component) => prepared.get(component)?.success !== true);
      if (uploadFailed) {
        resultMap = new Map(
          components.map((component) => {
            const validationFailure = validationFailures.get(component);
            if (validationFailure) {
              options.onError?.(component, new Error(validationFailure.error));
              return [component, validationFailure];
            }
            const earlyResult = earlyResults.get(component);
            if (earlyResult) {
              // Already reported (onError) by the scheduler when it failed.
              return [component, earlyResult];
            }
            const result = prepared.get(component);
            if (earlyFailures.length > 0 && !result) {
              const aborted = makeSkippedResult(
                component,
                options,
                `Not started because the Durable Object migration deployment of ${earlyFailures.join(', ')} failed`,
                contexts.get(component)
              );
              options.onError?.(component, new Error(aborted.error));
              return [component, aborted];
            }
            if (!result || result.success) {
              const aborted = makeSkippedResult(
                component,
                options,
                result
                  ? 'Version was uploaded but not promoted because another upload failed'
                  : 'Direct deployment was not started because another version upload failed',
                contexts.get(component)
              );
              options.onError?.(component, new Error(aborted.error));
              return [component, aborted];
            }
            options.onError?.(component, new Error(result.error));
            return [component, result];
          })
        );
      } else {
        // Validate every non-versioned trigger and snapshot exact baseline traffic
        // before the first remote mutation. This gives the traffic phase a safe
        // rollback barrier while keeping trigger changes outside that transaction.
        const commitPreflight = await runBoundedPool(
          versionedComponents,
          throttle,
          async (component) => {
            const context = contexts.get(component)!;
            try {
              await validateWorkerTriggers(context, options, throttle);
              return {
                component,
                snapshot: await readWorkerTrafficSnapshot(context, options, throttle),
              };
            } catch (error) {
              return { component, failure: deploymentFailure(context, error) };
            }
          }
        );
        const preflightFailed = versionedComponents.some(
          (component) => commitPreflight.get(component)?.failure !== undefined
        );

        // The early direct deployment happened before the (possibly long) uploads and preflight.
        // The old order renewed and verified its lease right before promotion; do the same here so
        // a lease lost in the meantime stops every promotion instead of promoting dependants
        // against a Worker another actor may have changed.
        const earlyLeaseFailures = preflightFailed
          ? new Map<WorkerComponent, DeployResult>()
          : await verifyEarlyDeploymentLeases(earlyDirectComponents, earlyResults, options);
        for (const [component, failure] of earlyLeaseFailures) {
          earlyResults.set(component, failure);
          options.onError?.(component, new Error(failure.error));
        }

        if (preflightFailed || earlyLeaseFailures.size > 0) {
          resultMap = new Map(
            components.map((component) => {
              const failure = commitPreflight.get(component)?.failure;
              if (failure) {
                options.onError?.(component, new Error(failure.error));
                return [component, failure];
              }
              const earlyResult = earlyResults.get(component);
              if (earlyResult) return [component, earlyResult];
              const aborted = makeSkippedResult(
                component,
                options,
                preflightFailed
                  ? 'Deployment was not started because staged trigger validation or baseline capture failed'
                  : `Version was uploaded but not promoted because the deployment lease of ${[...earlyLeaseFailures.keys()].join(', ')} could not be verified`,
                contexts.get(component)
              );
              options.onError?.(component, new Error(aborted.error));
              return [component, aborted];
            })
          );
        } else {
          const attemptedVersionPromotions: WorkerComponent[] = [];
          resultMap = await runDependencyScheduler(
            components,
            options,
            throttle,
            async (component) => {
              const context = contexts.get(component)!;
              if (context.requiresDirectDeployment) {
                options.onProgress?.(
                  `${context.workerName} contains Durable Object migrations; using direct deploy.`
                );
                return deployWorkerDirect(context, options, throttle);
              }
              attemptedVersionPromotions.push(component);
              try {
                await assertWorkerTrafficUnchanged(
                  context,
                  commitPreflight.get(component)!.snapshot!,
                  options,
                  throttle
                );
              } catch (error) {
                return deploymentFailure(context, error);
              }
              return deployWorkerTraffic(
                context,
                [`${prepared.get(component)!.cloudflareVersionId!}@100%`],
                options,
                throttle
              );
            },
            // The early direct deployment is already final: seed it so it is neither deployed nor
            // reported as skipped again, while dependants still see it as completed.
            { stopOnFailure: true, initialResults: earlyResults }
          );

          const trafficFailure = components.find(
            (component) => resultMap.get(component)?.success === false
          );
          if (trafficFailure) {
            const failedTrafficResult = resultMap.get(trafficFailure)!;
            if (failedTrafficResult.trafficCommitted) {
              // The exact workspace capability was lost after Cloudflare accepted a promotion.
              // Its outcome is committed/ambiguous and the same invalid capability must never be
              // used to issue rollback mutations. Preserve evidence for every promotion that may
              // already be serving so resume can reconcile from provider state.
              for (const component of attemptedVersionPromotions) {
                const previous = resultMap.get(component)!;
                resultMap.set(component, {
                  ...previous,
                  success: false,
                  trafficCommitted: previous.success || previous.trafficCommitted === true,
                  error: `${previous.error ? `${previous.error}; ` : ''}rollback skipped because the deploy-config lock was lost after a provider mutation in ${trafficFailure}`,
                });
              }
            } else {
              const recoveryOptions: DeployOptions = {
                ...options,
                signal: undefined,
                concurrency: 1,
              };
              const recoveryThrottle = makeThrottle(recoveryOptions);
              const rollbackFailures = new Map<WorkerComponent, string>();
              for (const component of [...attemptedVersionPromotions].reverse()) {
                const snapshot = commitPreflight.get(component)?.snapshot;
                if (!snapshot) {
                  continue;
                }
                const newVersionId = prepared.get(component)!.cloudflareVersionId!;
                try {
                  await assertWorkerTrafficOwnedForRollback(
                    contexts.get(component)!,
                    snapshot,
                    newVersionId,
                    recoveryOptions,
                    recoveryThrottle
                  );
                } catch (error) {
                  rollbackFailures.set(component, getErrorText(error));
                  continue;
                }
                const rollback = await deployWorkerTraffic(
                  contexts.get(component)!,
                  snapshot.specs,
                  recoveryOptions,
                  recoveryThrottle,
                  `Rolling back ${getWorkerName(options.env, component)}`
                );
                if (!rollback.success) {
                  rollbackFailures.set(component, rollback.error || 'unknown rollback error');
                }
              }

              for (const component of attemptedVersionPromotions) {
                const previous = resultMap.get(component)!;
                const rollbackError = rollbackFailures.get(component);
                resultMap.set(component, {
                  ...previous,
                  success: false,
                  deployedAt: rollbackError ? previous.deployedAt : undefined,
                  trafficCommitted: rollbackError ? true : false,
                  error: rollbackError
                    ? `${previous.error || `Staged deployment failed in ${trafficFailure}`}; rollback failed: ${rollbackError}`
                    : `${previous.error ? `${previous.error}; ` : ''}Rolled back because staged deployment failed in ${trafficFailure}`,
                });
              }
            }
          } else {
            // All version traffic is now committed. Synchronize non-versioned
            // routes/domains/crons serially so a failure is explicit and resumable.
            let triggerFailure: WorkerComponent | undefined;
            for (const component of versionedComponents) {
              const trafficResult = resultMap.get(component)!;
              if (triggerFailure) {
                resultMap.set(component, {
                  ...trafficResult,
                  success: false,
                  trafficCommitted: true,
                  error: `Traffic committed, but trigger synchronization was skipped after ${triggerFailure} failed`,
                });
                continue;
              }
              try {
                await applyWorkerTriggers(contexts.get(component)!, options, throttle);
                options.onProgress?.(
                  `  ✓ ${getWorkerName(options.env, component)} promoted successfully`
                );
              } catch (error) {
                triggerFailure = component;
                resultMap.set(component, {
                  ...trafficResult,
                  success: false,
                  trafficCommitted: true,
                  error: `Traffic committed, but trigger synchronization failed: ${sanitizeDeploymentErrorMessage(
                    getErrorText(error)
                  )}`,
                });
              }
            }
          }
        }
      }
    } else {
      let bootstrapControlResult: DeployResult | undefined;
      let bootstrapAuthResult: DeployResult | undefined;
      let fullAuthResult: DeployResult | undefined;
      let bootstrapBridgeResult: DeployResult | undefined;
      let fullBridgeResult: DeployResult | undefined;
      let bootstrapVcResult: DeployResult | undefined;
      let fullVcResult: DeployResult | undefined;
      resultMap = await runDependencyScheduler(components, options, throttle, async (component) => {
        const failure = validationFailures.get(component);
        if (failure) {
          return failure;
        }
        if (component === 'ar-control' && controlBootstrapConfig) {
          options.onProgress?.(
            'Deploying initial ar-control bootstrap without runtime smoke bindings...'
          );
          bootstrapControlResult = await deployWorkerDirect(
            contexts.get(component)!,
            { ...options, configFile: controlBootstrapConfig },
            throttle
          );
          return bootstrapControlResult;
        }
        if (component === 'ar-auth' && authBootstrapConfig) {
          options.onProgress?.(
            'Deploying initial ar-auth bootstrap without ACCOUNT_PROVISIONER...'
          );
          bootstrapAuthResult = await deployWorkerDirect(
            contexts.get(component)!,
            { ...options, configFile: authBootstrapConfig },
            throttle
          );
          return bootstrapAuthResult;
        }
        if (component === 'ar-bridge' && bridgeBootstrapConfig) {
          options.onProgress?.(
            'Deploying initial ar-bridge bootstrap without EXTERNAL_IDP_ACCOUNT_PROVISIONER...'
          );
          bootstrapBridgeResult = await deployWorkerDirect(
            contexts.get(component)!,
            { ...options, configFile: bridgeBootstrapConfig },
            throttle
          );
          return bootstrapBridgeResult;
        }
        if (component === 'ar-vc' && vcBootstrapConfig) {
          options.onProgress?.(
            'Deploying initial ar-vc bootstrap without ADMIN_CREDENTIAL_ELIGIBILITY...'
          );
          bootstrapVcResult = await deployWorkerDirect(
            contexts.get(component)!,
            { ...options, configFile: vcBootstrapConfig },
            throttle
          );
          return bootstrapVcResult;
        }
        const result = await deployWorkerDirect(contexts.get(component)!, options, throttle);
        if (
          component !== 'ar-management' ||
          (!authBootstrapConfig && !bridgeBootstrapConfig && !vcBootstrapConfig) ||
          !result.success
        ) {
          return result;
        }

        if (bridgeBootstrapConfig) {
          options.onProgress?.(
            'Redeploying ar-bridge with the authenticated EXTERNAL_IDP_ACCOUNT_PROVISIONER binding...'
          );
          const promotedBridge = await deployWorkerDirect(
            contexts.get('ar-bridge')!,
            options,
            throttle
          );
          if (promotedBridge.success) {
            fullBridgeResult = promotedBridge;
          } else {
            fullBridgeResult = {
              ...promotedBridge,
              success: false,
              trafficCommitted: true,
              deployedAt: bootstrapBridgeResult?.deployedAt,
              error: `Initial Bridge bootstrap is still active; full Bridge redeploy failed: ${promotedBridge.error || 'unknown error'}`,
            };
            return {
              ...result,
              success: false,
              trafficCommitted: true,
              error: `Management deployed, but full Bridge redeploy failed: ${promotedBridge.error || 'unknown error'}`,
            };
          }
        }
        if (authBootstrapConfig) {
          options.onProgress?.(
            'Redeploying ar-auth with the authenticated ACCOUNT_PROVISIONER binding...'
          );
          const promoted = await deployWorkerDirect(contexts.get('ar-auth')!, options, throttle);
          if (promoted.success) {
            fullAuthResult = promoted;
          } else {
            fullAuthResult = {
              ...promoted,
              success: false,
              trafficCommitted: true,
              deployedAt: bootstrapAuthResult?.deployedAt,
              error: `Initial Auth bootstrap is still active; full Auth redeploy failed: ${promoted.error || 'unknown error'}`,
            };
            return {
              ...result,
              success: false,
              trafficCommitted: true,
              error: `Management deployed, but full Auth redeploy failed: ${promoted.error || 'unknown error'}`,
            };
          }
        }
        if (vcBootstrapConfig) {
          options.onProgress?.(
            'Redeploying ar-vc with the ADMIN_CREDENTIAL_ELIGIBILITY binding...'
          );
          const promotedVc = await deployWorkerDirect(contexts.get('ar-vc')!, options, throttle);
          if (promotedVc.success) {
            fullVcResult = promotedVc;
          } else {
            fullVcResult = {
              ...promotedVc,
              success: false,
              trafficCommitted: true,
              deployedAt: bootstrapVcResult?.deployedAt,
              error: `Initial VC bootstrap is still active; full VC redeploy failed: ${promotedVc.error || 'unknown error'}`,
            };
            return {
              ...result,
              success: false,
              trafficCommitted: true,
              error: `Management deployed, but full VC redeploy failed: ${promotedVc.error || 'unknown error'}`,
            };
          }
        }
        return result;
      });
      if (controlBootstrapConfig) {
        if (options.deferInitialControlSmokeBindingRestore) {
          if (!bootstrapControlResult?.success) {
            resultMap.set(
              'ar-control',
              bootstrapControlResult ??
                makeSkippedResult(
                  'ar-control',
                  options,
                  'Initial Control bootstrap did not complete',
                  contexts.get('ar-control')
                )
            );
          }
        } else {
          const existing = new Set(options.existingComponents ?? []);
          const unavailableTarget = CONTROL_SMOKE_TARGET_COMPONENTS.find((component) =>
            components.includes(component)
              ? resultMap.get(component)?.success !== true
              : !existing.has(component)
          );
          if (bootstrapControlResult?.success && !unavailableTarget) {
            options.onProgress?.(
              'Redeploying ar-control with authenticated runtime smoke bindings...'
            );
            const fullControlResult = await deployWorkerDirect(
              contexts.get('ar-control')!,
              options,
              throttle
            );
            resultMap.set(
              'ar-control',
              fullControlResult.success
                ? fullControlResult
                : {
                    ...fullControlResult,
                    success: false,
                    trafficCommitted: true,
                    deployedAt: bootstrapControlResult.deployedAt,
                    error: `Initial Control bootstrap is still active; full Control redeploy failed: ${fullControlResult.error || 'unknown error'}`,
                  }
            );
          } else {
            resultMap.set('ar-control', {
              ...(bootstrapControlResult ??
                makeSkippedResult(
                  'ar-control',
                  options,
                  'Initial Control bootstrap did not complete',
                  contexts.get('ar-control')
                )),
              success: false,
              trafficCommitted: bootstrapControlResult?.success === true,
              error:
                bootstrapControlResult?.success === true
                  ? `Initial Control bootstrap is active, but smoke target ${unavailableTarget || 'unknown'} is unavailable`
                  : bootstrapControlResult?.error || 'Initial Control bootstrap did not complete',
            });
          }
        }
      }
      if (authBootstrapConfig) {
        resultMap.set(
          'ar-auth',
          fullAuthResult ?? {
            ...(bootstrapAuthResult ??
              makeSkippedResult(
                'ar-auth',
                options,
                'Initial Auth bootstrap did not complete',
                contexts.get('ar-auth')
              )),
            success: false,
            trafficCommitted: bootstrapAuthResult?.success === true,
            error:
              bootstrapAuthResult?.success === true
                ? 'Initial Auth bootstrap is active, but Management did not complete the full Auth redeploy'
                : bootstrapAuthResult?.error || 'Initial Auth bootstrap did not complete',
          }
        );
      }
      if (bridgeBootstrapConfig) {
        resultMap.set(
          'ar-bridge',
          fullBridgeResult ?? {
            ...(bootstrapBridgeResult ??
              makeSkippedResult(
                'ar-bridge',
                options,
                'Initial Bridge bootstrap did not complete',
                contexts.get('ar-bridge')
              )),
            success: false,
            trafficCommitted: bootstrapBridgeResult?.trafficCommitted,
            error:
              bootstrapBridgeResult?.error ||
              'Initial Bridge bootstrap remains active because Management or full Bridge deployment did not complete',
          }
        );
      }
      if (vcBootstrapConfig) {
        resultMap.set(
          'ar-vc',
          fullVcResult ?? {
            ...(bootstrapVcResult ??
              makeSkippedResult(
                'ar-vc',
                options,
                'Initial VC bootstrap did not complete',
                contexts.get('ar-vc')
              )),
            success: false,
            trafficCommitted:
              bootstrapVcResult?.success === true || bootstrapVcResult?.trafficCommitted === true,
            error:
              bootstrapVcResult?.success === true
                ? 'Initial VC bootstrap is active, but Management did not complete the full VC redeploy'
                : bootstrapVcResult?.error || 'Initial VC bootstrap did not complete',
          }
        );
      }
    }

    const allResults = components.map(
      (component) =>
        resultMap.get(component) ??
        makeSkippedResult(
          component,
          options,
          'Deployment did not produce a result',
          contexts.get(component)
        )
    );
    if (!options.dryRun && options.cleanupLegacyStaticSecrets) {
      const cleanupResult = await cleanupLegacyStaticSecrets(
        options,
        allResults.filter((result) => result.success).map((result) => result.component)
      );
      for (const result of allResults) {
        const activeVersionId = cleanupResult.activeVersionIds[result.component];
        if (activeVersionId) {
          result.cloudflareVersionId = activeVersionId;
          result.deployedAt = new Date().toISOString();
        }
      }
      for (const failure of cleanupResult.failures) {
        const result = allResults.find((candidate) => candidate.component === failure.component);
        if (result) {
          result.success = false;
          result.trafficCommitted = true;
          result.error = `Worker deployed, but legacy static secret cleanup failed: ${failure.error}`;
        }
      }
    }
    if (ownsLeaseSession) {
      // Close before the summary is built: a takeover first noticed while releasing means the
      // leased Workers were not protected for the whole deployment, and the summary must say so.
      // The close happens exactly once; the finally below only covers the error path.
      leaseSessionClosed = true;
      options.deploymentLeaseSession = undefined;
      const takenOver = await closeWorkerDeploymentLeaseSession(
        leaseSession,
        allResults.every((result) => result.success),
        { reportTakeover: true }
      );
      for (const component of takenOver) {
        const result = allResults.find((candidate) => candidate.component === component);
        if (!result?.success) continue;
        result.success = false;
        result.trafficCommitted = true;
        result.error =
          'Worker deployed, but its deployment lease was taken over by another operation before release; verify the live deployment before relying on this result';
      }
    }
    const completedAt = new Date().toISOString();
    const successCount = allResults.filter((result) => result.success).length;
    const failedCount = allResults.length - successCount;
    const summary: DeploymentSummary = {
      totalComponents: allResults.length,
      successCount,
      failedCount,
      results: allResults,
      startedAt,
      completedAt,
      duration: Date.now() - startTime,
    };

    options.onProgress?.('\n━━━ Deployment Summary ━━━');
    options.onProgress?.(`Total: ${summary.totalComponents}`);
    options.onProgress?.(`Success: ${successCount}`);
    options.onProgress?.(`Failed: ${failedCount}`);
    options.onProgress?.(`Duration: ${(summary.duration / 1000).toFixed(1)}s`);
    for (const result of allResults.filter((candidate) => !candidate.success)) {
      options.onProgress?.(`  • ${result.component}: ${result.error}`);
    }
    return summary;
  } finally {
    if (ownsLeaseSession && !leaseSessionClosed) {
      options.deploymentLeaseSession = undefined;
      await closeWorkerDeploymentLeaseSession(leaseSession, false, { reportTakeover: true });
    }
  }
}

// =============================================================================
// Lock File Update
// =============================================================================

/**
 * Update lock file with deployment results
 */
export function updateLockWithDeployments(lock: AuthrimLock, results: DeployResult[]): AuthrimLock {
  const workers: Record<string, WorkerEntry> = { ...lock.workers };
  const workerScriptOwnership = { ...lock.workerScriptOwnership };

  for (const result of results) {
    // A post-traffic trigger/cleanup failure remains an incomplete deployment. Do not advance its
    // recorded product version, otherwise a resume can skip the reconciliation that failed.
    if (!result.success) continue;
    if (!result.deployedAt || !result.cloudflareVersionId || !result.cloudflareScriptTag) {
      throw new Error(`worker_deployment_exact_version_unavailable:${result.component}`);
    }
    workers[result.component] = {
      name: result.workerName,
      deployedAt: result.deployedAt,
      version: result.version,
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

// =============================================================================
// Secrets Upload
// =============================================================================

/** Load only the local secret files needed by the selected Workers. */
export async function loadDeploySecretsFromKeys(
  keysDir: string | undefined,
  workers?: WorkerComponent[],
  options: Partial<Pick<DeployOptions, 'rootDir' | 'env'>> &
    Pick<DeployOptions, 'replicationWriter'> = {}
): Promise<Record<string, string>> {
  const context =
    options.rootDir && options.env ? { rootDir: options.rootDir, env: options.env } : undefined;
  const dependencies = context
    ? effectiveWorkerDependencies(context)
    : WORKER_DEPLOYMENT_DEPENDENCIES;
  const targetSet = new Set(workers ?? CORE_WORKER_COMPONENTS);
  const visitDependencies = (component: WorkerComponent): void => {
    for (const dependency of dependencies[component]) {
      if (!targetSet.has(dependency)) {
        targetSet.add(dependency);
        visitDependencies(dependency);
      }
    }
  };
  for (const component of [...targetSet]) {
    visitDependencies(component);
  }
  const targetWorkers = [...targetSet];
  const secretNames = new Set(
    targetWorkers.flatMap((worker) =>
      getSecretNamesForWorker(worker, {
        logArchive: Boolean(context && generatedWorkerLogArchiveMode(worker, context)),
        logArchiveCold: Boolean(context && generatedWorkerLogArchiveCold(worker, context)),
        replicationWriter: options.replicationWriter,
      })
    )
  );
  const secrets: Record<string, string> = {};

  if (keysDir && context && secretNames.has('LOG_ARCHIVE_ROOT_KEYRING')) {
    const config = parseConfig(
      JSON.parse(
        await readFile(
          getEnvironmentPaths({ baseDir: context.rootDir, env: context.env }).config,
          'utf8'
        )
      )
    );
    if (!config.logging?.archive) throw new Error('log_archive_configuration_required');
    await ensureLogArchiveRootKeyring(keysDir, {
      keyVersion: config.logging.archive.objectEncryptionKeyVersion,
      requireExisting: true,
    });
  }

  for (const secretName of secretNames) {
    if (EPHEMERAL_ENV_SECRET_NAMES.includes(secretName)) {
      const value = process.env[secretName]?.trim();
      if (value) {
        secrets[secretName] = value;
      }
      continue;
    }
    if (CHECKED_LOG_ARCHIVE_TOKENS.has(secretName)) {
      // Same precedence as provisioning: the environment override wins over the key file.
      const fromEnvironment = process.env[secretName]?.trim();
      if (fromEnvironment) {
        secrets[secretName] = assertColdTokenShape(fromEnvironment);
        continue;
      }
    }
    const fileName = SECRET_KEY_FILES[secretName];
    if (!fileName) {
      continue;
    }
    const filePath = keysDir ? join(keysDir, fileName) : undefined;
    if (
      filePath &&
      (existsSync(filePath) ||
        // A dangling link is a misconfigured file, not an absent one.
        (CHECKED_LOG_ARCHIVE_TOKENS.has(secretName) &&
          lstatSync(filePath, { throwIfNoEntry: false }) !== undefined))
    ) {
      // The cold token takes the same private-file checks (no symlink, owner-only) as provisioning.
      const value = CHECKED_LOG_ARCHIVE_TOKENS.has(secretName)
        ? ((await readPrivateFileSecurely(filePath, {
            maxBytes: 16 * 1024,
            invalidError: 'log_archive_secret_file_invalid',
            permissionsError: 'log_archive_secret_file_permissions_invalid',
          })) ?? '')
        : await readFile(filePath, 'utf-8');
      if (!value.trim()) {
        // An explicit but blank key file is a mistake, never "leave the Worker's secret as is".
        throw new Error(`deploy_secret_file_blank:${fileName}`);
      }
      // A cold token with a line break would fail only at runtime, and must never reach an error text.
      if (CHECKED_LOG_ARCHIVE_TOKENS.has(secretName)) assertColdTokenShape(value.trim());
      if (secretName === CLAIMS_DIGEST_KEYRING_SECRET) {
        // A keyring setup generated and no deploy has confirmed yet: remembered by its value.
        const pending = await readUnconfirmedClaimsDigestKeyring(filePath);
        if (pending) unconfirmedClaimsDigestKeyrings.set(pending.fingerprint, pending.markerPath);
      }
      // A Lookup HMAC key file may end in a newline (editors and `echo` add one). Control's
      // fingerprint covers the key without surrounding whitespace, and the runtime hashes the
      // secret exactly as delivered, so the trimmed key is what must be distributed.
      secrets[secretName] =
        LOOKUP_HMAC_SECRET_NAME.test(secretName) ||
        secretName === 'AUTHRIM_REPLICATION_WRITER_SECRET' ||
        CHECKED_LOG_ARCHIVE_TOKENS.has(secretName)
          ? value.trim()
          : value;
    }
  }
  if (keysDir) {
    // The HAIP x5c CA files are all-or-nothing and must be one generation.
    const read = async (name: string): Promise<string | undefined> => {
      const path = join(keysDir, name);
      return existsSync(path) ? readFile(path, 'utf-8') : undefined;
    };
    assertVcCaFilesConsistent({
      privateKeyPem: await read('vc_issuing_ca_private.pem'),
      certificateBase64: await read('vc_issuing_ca_certificate.b64.txt'),
      fingerprints: await read('vc_x5c_issuing_ca_sha256.txt'),
    });
  }
  return secrets;
}

/**
 * Upload secrets to all workers that need them
 *
 * Uses --env flag to target the correct environment section in wrangler.toml
 */
async function uploadSecretsWithoutLease(
  secrets: Record<string, string>,
  options: DeployOptions,
  workers?: WorkerComponent[]
): Promise<{ success: boolean; errors: string[] }> {
  const { env, rootDir, onProgress, dryRun } = options;
  const errors: string[] = [];
  const targetWorkers = getSecretTargetWorkers(workers, options);
  const throttle = makeThrottle(options);

  await runBoundedPool(targetWorkers, throttle, async (component) => {
    const workerName = getWorkerName(env, component);
    const packageDir = join(rootDir, 'packages', component);
    const workerSecrets = getSecretsForWorker(component, secrets, options);
    if (!existsSync(packageDir) || Object.keys(workerSecrets).length === 0) {
      return;
    }
    if (dryRun) {
      onProgress?.(
        `  [DRY RUN] Would upload ${Object.keys(workerSecrets).length} secret(s) to ${workerName}`
      );
      return;
    }

    try {
      const context = await getWorkerDeploymentContext(component, options);
      if (isDeployResult(context)) {
        throw new Error(context.error || 'Failed to resolve Worker deployment context');
      }
      await runWithAdaptiveRetry(
        `Uploading ${Object.keys(workerSecrets).length} secret(s) to ${workerName}`,
        options,
        throttle,
        () =>
          runAuthorizedWorkerMutation(context, options, throttle, () =>
            // Secret values cannot be read back, so an unknown outcome is not reconciled. Replaying
            // the same merge-patch leaves the same values bound; each replay adds one more version.
            callWorkerApi(options, (call) =>
              bulkUpdateWorkerSecrets(workerName, workerSecrets, call)
            )
          )
      );
      onProgress?.(`  ✓ ${workerName} secrets uploaded in one batch`);
    } catch (error) {
      const errorMsg = `Failed to upload secrets to ${workerName}: ${sanitizeDeploymentErrorMessage(
        getErrorText(error)
      )}`;
      errors.push(errorMsg);
      onProgress?.(`  ✗ ${errorMsg}`);
    }
  });

  return {
    success: errors.length === 0,
    errors,
  };
}

export async function uploadSecrets(
  secrets: Record<string, string>,
  options: DeployOptions,
  workers?: WorkerComponent[]
): Promise<{ success: boolean; errors: string[] }> {
  await assertDeployConfigLockProof(options);
  const components = getSecretTargetWorkers(workers, options);
  await assertLogArchiveDeploymentState(options, components);
  if (options.deploymentLeaseSession || options.dryRun || !options.deploymentLease) {
    return uploadSecretsWithoutLease(secrets, options, workers);
  }
  const contexts = new Map<WorkerComponent, WorkerDeploymentContext>();
  for (const component of components) {
    const context = await getWorkerDeploymentContext(component, options);
    if (!isDeployResult(context)) contexts.set(component, context);
  }
  const throttle = makeThrottle(options);
  const session = await createWorkerDeploymentLeaseSession(options, components, contexts, throttle);
  if (!session) return uploadSecretsWithoutLease(secrets, options, workers);
  options.deploymentLeaseSession = session;
  let success = false;
  try {
    const result = await uploadSecretsWithoutLease(secrets, options, workers);
    success = result.success;
    return result;
  } finally {
    options.deploymentLeaseSession = undefined;
    await closeWorkerDeploymentLeaseSession(session, success);
  }
}

// =============================================================================
// UI Workers Deployment
// =============================================================================

/** UI component type (separate from core Authrim Worker components) */
export type UiWorkerComponent = 'ar-admin-ui' | 'ar-login-ui';

/** All UI components deployed as Workers static assets */
export const UI_WORKER_COMPONENTS: UiWorkerComponent[] = ['ar-admin-ui', 'ar-login-ui'];

export interface UiWorkerBindingTargets {
  loginUi: boolean;
  adminUi: boolean;
}

type UiWorkerCliCommand =
  | { kind: 'deploy' | 'versions upload'; secretsFile?: string }
  | { kind: 'triggers deploy'; dryRun?: boolean };

/**
 * Run one deployment command of a UI Worker with the CLI its environment deploys with.
 *
 * Under cf every command deploys the Build Output made right after the UI build
 * (`prebuildUiWorkerForCf`), so cf never builds the package itself.
 */
async function runUiWorkerCli(input: {
  tool: WorkerDeployTool;
  env: string;
  uiDir: string;
  command: UiWorkerCliCommand;
  reject: boolean;
  signal?: AbortSignal;
  commandEnv?: Readonly<Record<string, string>>;
}): Promise<{ stdout: string; stderr: string; exitCode: number | undefined }> {
  const { command } = input;
  const read = (result: { stdout?: unknown; stderr?: unknown; exitCode?: number }) => ({
    stdout: typeof result.stdout === 'string' ? result.stdout : '',
    stderr: typeof result.stderr === 'string' ? result.stderr : '',
    exitCode: result.exitCode,
  });
  if (input.tool === 'cf') {
    const cf = cfWorkerCommandInvocation(
      input.env,
      command.kind === 'triggers deploy'
        ? { kind: 'triggers deploy', dryRun: command.dryRun, prebuilt: true }
        : {
            kind: command.kind === 'deploy' ? 'deploy' : 'versions create',
            secretsFile: command.secretsFile,
            prebuilt: true,
          },
      input.commandEnv
    );
    return read(
      await execa(cf.file, cf.args, {
        cwd: input.uiDir,
        reject: input.reject,
        cancelSignal: input.signal,
        env: cf.env,
        extendEnv: false,
        stdin: 'ignore',
      })
    );
  }
  const args =
    command.kind === 'triggers deploy'
      ? [
          'triggers',
          'deploy',
          ...(command.dryRun ? ['--dry-run'] : []),
          '--config',
          'wrangler.toml',
        ]
      : [
          ...(command.kind === 'deploy' ? ['deploy'] : ['versions', 'upload']),
          ...WORKER_BUNDLE_UPLOAD_ARGS,
          '--config',
          'wrangler.toml',
          ...(command.secretsFile ? ['--secrets-file', command.secretsFile] : []),
        ];
  return read(
    await execa('pnpm', ['exec', 'wrangler', ...args], {
      cwd: input.uiDir,
      reject: input.reject,
      cancelSignal: input.signal,
      ...(input.commandEnv ? { env: { ...input.commandEnv } } : {}),
    })
  );
}

/**
 * Stage the cf files of a UI Worker and bundle the UI that was just built into the Build Output
 * its cf commands deploy.
 */
async function prebuildUiWorkerForCf(input: {
  uiDir: string;
  sourcePackage: string;
  settings: Parameters<typeof generateUiWorkersWranglerConfig>[0];
  signal?: AbortSignal;
}): Promise<void> {
  await stageCfUiWorkerDeployFiles({
    packageDir: input.uiDir,
    sourcePackage: input.sourcePackage,
    settings: input.settings,
  });
  // Never deploy what an earlier build left behind if this one writes nothing.
  await removeCfBuildOutput(input.uiDir);
  const build = cfPrebuildInvocation(input.uiDir, input.settings.env);
  await execa(build.file, build.args, {
    cwd: input.uiDir,
    cancelSignal: input.signal,
    env: build.env,
    extendEnv: false,
    stdin: 'ignore',
  });
  if (!existsSync(join(input.uiDir, CF_BUILD_OUTPUT_DIRECTORY, 'v1', 'config.json'))) {
    throw new Error(`cf_ui_worker_build_output_missing:${input.sourcePackage}`);
  }
}

/**
 * A UI Worker's `wrangler deploy` committed its upload but the post-upload readback said the
 * Worker does not exist (fresh-Worker propagation lag). Wrangler stopped before applying routes
 * and custom domains. Adopt the live Version, journal ownership, then apply only the triggers.
 * Failures here are not retryable: the upload is live and a replay could not be proven safe.
 */
async function recoverUiWorkerAfterReadbackNotFound(
  uiWorkerName: string,
  uiDir: string,
  options: DeployOptions,
  throttle: DeploymentThrottle,
  onActiveVersion: (versionId: string) => void,
  tool: WorkerDeployTool
): Promise<string> {
  try {
    const activeVersionId = await retryWhileFreshWorkerInvisible(
      uiWorkerName,
      options,
      async () => {
        const deployments = await runWithAdaptiveRetry(
          `Reading current deployment for ${uiWorkerName}`,
          options,
          throttle,
          () => callWorkerApi(options, (call) => listWorkerDeployments(uiWorkerName, call))
        );
        return parseActiveVersionFromDeploymentList(uiWorkerName, deployments);
      }
    );
    onActiveVersion(activeVersionId);
    await options.workerScriptOwnership?.checkpointCommittedVersion(uiWorkerName, activeVersionId);
    await options.workerScriptOwnership?.captureAfterMutation(uiWorkerName);
    options.onProgress?.(
      `  ⏳ ${uiWorkerName} code is active; retrying only its failed triggers...`
    );
    await retryWhileFreshWorkerInvisible(uiWorkerName, options, () =>
      runWithAdaptiveRetry(
        `Applying UI Worker triggers ${uiWorkerName}`,
        options,
        throttle,
        async () => {
          await assertDeployConfigLockProof(options);
          await options.workerScriptOwnership?.assertBeforeMutation(uiWorkerName);
          const result = await runUiWorkerCli({
            tool,
            env: options.env,
            uiDir,
            command: { kind: 'triggers deploy' },
            reject: true,
            signal: options.signal,
          });
          await assertDeployConfigLockProofAfterMutation(options);
          return result;
        }
      )
    );
    options.onProgress?.(
      `  ✓ ${uiWorkerName} triggers reconciled without replaying the Worker upload`
    );
    return activeVersionId;
  } catch (recoveryError) {
    throw new NonRetryableDeploymentError(
      `Partial trigger deployment recovery failed for ${uiWorkerName}: ${sanitizeDeploymentErrorMessage(
        getErrorText(recoveryError)
      )}`
    );
  }
}

async function cloudflareWorkerHasActiveDeployment(
  workerName: string,
  cwd: string,
  options: DeployOptions,
  throttle: DeploymentThrottle,
  expectedVersionId?: string
): Promise<boolean> {
  return runWithAdaptiveRetry(
    `Checking Worker deployment ${workerName}`,
    options,
    throttle,
    async () => {
      // A dedicated Workers token, when configured, is the credential for this read (Wrangler got
      // it as CLOUDFLARE_API_TOKEN); it is never refreshed and never enters an error.
      const workersToken = process.env.CLOUDFLARE_WORKERS_API_TOKEN?.trim();
      const withWorkersToken = (call: WorkerApiCallOptions): WorkerApiCallOptions =>
        workersToken ? { ...call, apiToken: workersToken } : call;
      try {
        const deployments = await callWorkerApi(options, (call) =>
          listWorkerDeployments(workerName, withWorkersToken(call))
        );
        if (deployments.length > 0) return true;
      } catch (error) {
        if (isInvalidWorkerApiResponse(error)) {
          throw new Error(`Cloudflare returned invalid deployment JSON for ${workerName}`);
        }
        if (!isWorkerNotFoundRejection(error)) throw error;
      }

      const expected = expectedVersionId?.trim();
      if (!expected) return false;
      let version: unknown;
      try {
        version = await callWorkerApi(options, (call) =>
          getWorkerVersionDetail(workerName, expected, withWorkersToken(call))
        );
      } catch (error) {
        if (isWorkerNotFoundRejection(error)) return false;
        throw error;
      }
      if (
        version === null ||
        typeof version !== 'object' ||
        (version as { id?: unknown }).id !== expected
      ) {
        throw new Error(`Cloudflare returned invalid or mismatched version JSON for ${workerName}`);
      }
      return true;
    }
  );
}

/**
 * Resolve first-deploy UI binding targets from Cloudflare, not only from the
 * local lock. An unknown remote state fails closed so an API-only deploy can
 * never overwrite an existing production UI with placeholder settings.
 */
export async function resolveMissingUiWorkerBindingTargets(
  options: DeployOptions,
  enabled: UiWorkerBindingTargets
): Promise<UiWorkerBindingTargets> {
  const throttle = makeThrottle({ ...options, concurrency: 2 });
  const [loginExists, adminExists] = await Promise.all([
    enabled.loginUi
      ? cloudflareWorkerHasActiveDeployment(
          `${options.env}-ar-login-ui`,
          options.rootDir,
          options,
          throttle,
          options.expectedWorkerVersionIds?.['ar-login-ui']
        )
      : Promise.resolve(true),
    enabled.adminUi
      ? cloudflareWorkerHasActiveDeployment(
          `${options.env}-ar-admin-ui`,
          options.rootDir,
          options,
          throttle,
          options.expectedWorkerVersionIds?.['ar-admin-ui']
        )
      : Promise.resolve(true),
  ]);
  return {
    loginUi: enabled.loginUi && !loginExists,
    adminUi: enabled.adminUi && !adminExists,
  };
}

/** Resolve remote existence for lock-less CLI deployments without mutating traffic. */
export async function resolveExistingWorkerComponents(
  options: DeployOptions,
  components: readonly WorkerComponent[]
): Promise<WorkerComponent[]> {
  const throttle = makeThrottle(options);
  const results = await runBoundedPool(components, throttle, async (component) => ({
    component,
    exists: await cloudflareWorkerHasActiveDeployment(
      getWorkerName(options.env, component),
      join(options.rootDir, 'packages', component),
      options,
      throttle,
      options.expectedWorkerVersionIds?.[component]
    ),
  }));
  return components.filter((component) => results.get(component)?.exists === true);
}

/** Result for UI Workers deployment */
export interface UiWorkerDeployResult {
  component: UiWorkerComponent;
  projectName: string;
  success: boolean;
  error?: string;
  deployedAt?: string;
  cloudflareVersionId?: string;
  cloudflareScriptTag?: string;
  trafficCommitted?: boolean;
  duration?: number;
}

/** Options for deploying a single UI Worker component */
export interface UiWorkerDeployOptions extends DeployOptions {
  /**
   * Time this deployment as its own step (default). Pass false when the caller already times the
   * whole UI Worker step, so the timings do not list it twice. Per-Worker time is kept either way.
   */
  timePhase?: boolean;
  /** Reuse an existing UI build output. Wrangler config is still regenerated. */
  skipBuild?: boolean;
  /** UI Worker name (defaults to {env}-{component}) */
  projectName?: string;
  /** API base URL for the UI to connect to (e.g., https://prod-ar-router.workers.dev) */
  apiBaseUrl?: string;
  /** Path to ui.env file (.authrim/{env}/ui.env) - preferred over apiBaseUrl */
  uiEnvPath?: string;
  /** Component-specific UI env generated at deploy time */
  uiEnvConfig?: UiEnvConfig;
  /** Runtime backend URL for the UI Worker proxy (or a disable marker) */
  runtimeApiBackendUrl?: string;
  /** Service Binding name for UI Worker -> router communication (e.g., 'AR_ROUTER') */
  serviceBindingName?: string;
  /** Whether to expose the UI Worker on workers.dev */
  workersDev?: boolean;
  /** Custom-domain routes for the UI Worker */
  routes?: Array<{ pattern: string; zone_name?: string; custom_domain?: boolean }>;
  /** Optional Admin UI BFF machine credentials uploaded as UI Worker secrets */
  adminUiBffSecrets?: AdminUiBffWorkerSecrets;
  /**
   * Package built into this UI slot (defaults to the slot's own package). The Admin UI slot can
   * be filled by `ar-admin-console`; see resolveUiSourcePackage().
   */
  sourcePackage?: UiSourcePackage;
}

function assertNoPublicUiSourceMaps(uiDir: string): void {
  const publicAssetsDir = join(uiDir, '.svelte-kit', 'cloudflare');
  if (!existsSync(publicAssetsDir)) {
    return;
  }

  const pending = [publicAssetsDir];
  let sourceMapCount = 0;
  while (pending.length > 0) {
    const directory = pending.pop();
    if (!directory) {
      continue;
    }
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        pending.push(join(directory, entry.name));
      } else if (entry.isFile() && entry.name.endsWith('.map')) {
        sourceMapCount += 1;
      }
    }
  }

  if (sourceMapCount > 0) {
    throw new Error(`ui_public_source_maps_forbidden:${sourceMapCount}`);
  }
}

export function assertLoginUiBuildClientId(uiDir: string, expectedClientId: string): void {
  const publicAssetsDir = join(uiDir, '.svelte-kit', 'cloudflare');
  if (!existsSync(publicAssetsDir)) {
    throw new Error('login_ui_build_output_missing');
  }

  const pending = [publicAssetsDir];
  while (pending.length > 0) {
    const directory = pending.pop();
    if (!directory) continue;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const entryPath = join(directory, entry.name);
      if (entry.isDirectory()) {
        pending.push(entryPath);
        continue;
      }
      if (
        entry.isFile() &&
        (entry.name.endsWith('.js') || entry.name.endsWith('.html')) &&
        readFileSync(entryPath, 'utf8').includes(expectedClientId)
      ) {
        return;
      }
    }
  }

  throw new Error('login_ui_build_client_id_mismatch');
}

/**
 * Deploy a single UI package to Cloudflare Workers static assets.
 *
 * Deploys AdminUI/LoginUI as Workers static assets.
 */
/** Deploy one UI Worker, timed as one step of the running command (see `phase-timings.ts`). */
export async function deployUiWorkerComponent(
  component: UiWorkerComponent,
  options: UiWorkerDeployOptions
): Promise<UiWorkerDeployResult> {
  const phase =
    options.timePhase === false
      ? null
      : beginPhase(`${options.dryRun ? 'Planning' : 'Deploying'} ${component}`);
  // Counted as running from the start, so a command stopped part way still reports it.
  const reported = beginWorkerTiming(component);
  let success = false;
  try {
    const result = await deployUiWorkerComponentUntimed(component, options);
    success = result.success;
    return result;
  } finally {
    reported.end();
    setWorkerTimingResult(component, success);
    phase?.end(success ? 'ok' : 'failed');
  }
}

async function deployUiWorkerComponentUntimed(
  component: UiWorkerComponent,
  options: UiWorkerDeployOptions
): Promise<UiWorkerDeployResult> {
  const {
    env,
    rootDir,
    projectName,
    onProgress,
    dryRun,
    apiBaseUrl,
    uiEnvPath,
    uiEnvConfig,
    runtimeApiBackendUrl,
    serviceBindingName,
    workersDev,
    routes,
    adminUiBffSecrets,
    skipBuild,
    sourcePackage = component,
    maxRetries = 3,
    retryDelayMs = 5000,
  } = options;

  // Security: Validate environment name
  if (!isValidEnv(env)) {
    return {
      component,
      projectName: projectName || `${env}-${component}`,
      success: false,
      error: 'Invalid environment name',
      duration: 0,
    };
  }

  const uiDir = join(rootDir, 'packages', sourcePackage);
  const startTime = Date.now();

  if (!existsSync(uiDir)) {
    return {
      component,
      projectName: projectName || `${env}-${component}`,
      success: false,
      error: `${sourcePackage} package not found`,
      duration: Date.now() - startTime,
    };
  }

  // Track if we copied ui.env so we know to clean up
  let copiedUiEnv = false;
  let wrotePackageEnv = false;
  let uiTrafficCommitted = false;
  let uiCommittedVersionId: string | undefined;

  let uiTool: WorkerDeployTool = 'wrangler';
  try {
    await assertDeployConfigLockProof(options);
    uiTool = await resolveWorkerDeployTool({ rootDir, env });
    if (!dryRun) {
      // Wrangler refuses a package that still holds what a cf deployment built there.
      if (uiTool === 'wrangler') await removeCfBuildOutput(uiDir);
      onProgress?.('Checking local disk space before UI Worker deployment...');
      await assertLocalDeploymentCapacity({
        rootDir,
        phase: skipBuild ? 'Worker deployment' : 'package build',
        minimumFreeBytes: skipBuild ? MINIMUM_WORKER_DEPLOY_FREE_BYTES : MINIMUM_BUILD_FREE_BYTES,
        readAvailableBytes: options.readAvailableDiskBytes,
      });
    }
    // Build the UI first
    onProgress?.(`Building ${component}...`);

    if (!dryRun) {
      // A killed earlier build can leave another environment's package-level .env behind.
      // Remove it before preparing this build; every supported source is republished below.
      await assertDeployConfigLockProof(options);
      await cleanupPackageEnv(uiDir);
      const generatedUiEnv = uiEnvConfig;
      const runtimeSecretValue = serviceBindingName
        ? DISABLED_API_BACKEND_URL
        : (runtimeApiBackendUrl ?? DISABLED_API_BACKEND_URL);

      // Generate wrangler.toml for this environment before building.
      // This ensures the correct Worker name, runtime vars, and Service Binding
      // are applied when wrangler reads the file during `wrangler deploy`.
      const uiWorkerSettings: Parameters<typeof generateUiWorkersWranglerConfig>[0] = {
        component,
        env,
        needsProxy: !!serviceBindingName,
        workersDev,
        routes,
        vars: {
          ...generatedUiEnv,
          API_BACKEND_URL: runtimeSecretValue,
        },
      };
      // Written under cf as well: the SvelteKit adapter reads it during the UI build to lay the
      // output out for Workers static assets.
      const wranglerContent = generateUiWorkersWranglerConfig(uiWorkerSettings);
      await assertDeployConfigLockProof(options);
      await writePrivateFileAtomically(join(uiDir, 'wrangler.toml'), wranglerContent, 0o644);
      if (serviceBindingName) {
        onProgress?.(`  Generated wrangler.toml with Service Binding: ${serviceBindingName}`);
      } else {
        onProgress?.(`  Generated wrangler.toml for ${env}-${component}`);
      }

      // Prefer a component-specific env generated from config at deploy time.
      if (uiEnvConfig) {
        await assertDeployConfigLockProof(options);
        await saveUiEnv(join(uiDir, '.env'), uiEnvConfig);
        wrotePackageEnv = true;
        onProgress?.(`  Using generated env for ${component}`);
      }

      // Copy ui.env to package's .env for Vite to read during build
      // Priority: generated config > uiEnvPath (file) > apiBaseUrl (legacy env var approach)
      if (!wrotePackageEnv && uiEnvPath && (await uiEnvExists(uiEnvPath))) {
        await assertDeployConfigLockProof(options);
        await copyUiEnvToPackage(uiEnvPath, uiDir);
        copiedUiEnv = true;
        onProgress?.(`  Using env from: ${uiEnvPath}`);
      } else if (uiEnvPath) {
        // ui.env path specified but file doesn't exist
        onProgress?.(`  ⚠️  ui.env not found at: ${uiEnvPath}`);
        onProgress?.(`  Tip: Run 'authrim-setup deploy' to regenerate ui.env from config`);
        if (apiBaseUrl) {
          onProgress?.(`  Falling back to environment variable: ${apiBaseUrl}`);
        }
      } else if (apiBaseUrl) {
        // Legacy structure: pass via environment variable (may not work with Vite)
        onProgress?.(`  API URL (env): ${apiBaseUrl}`);
      } else {
        onProgress?.(`  ⚠️  No API URL configured - UI may not connect to backend`);
      }

      try {
        const buildEnv = buildUiWorkerBuildEnv(process.env, {
          apiBaseUrl,
          preferPackageEnv: wrotePackageEnv || copiedUiEnv,
        });

        if (skipBuild) {
          onProgress?.(`  Skipping ${component} build; using existing output`);
        } else {
          await assertDeployConfigLockProof(options);
          await execa('pnpm', ['run', 'build'], {
            cwd: uiDir,
            // Strip conflicting PUBLIC_* vars when a generated/copied .env exists.
            // Otherwise, inject PUBLIC_API_BASE_URL as the legacy fallback.
            env: buildEnv,
          });
        }
      } finally {
        // Always clean up .env after build (success or failure)
        if (copiedUiEnv || wrotePackageEnv) {
          await assertDeployConfigLockProof(options);
          await cleanupPackageEnv(uiDir);
        }
      }

      await assertDeployConfigLockProof(options);
      // Browser source maps are intentionally disabled. Fail closed if stale or
      // misconfigured build output would publish source through Static Assets.
      assertNoPublicUiSourceMaps(uiDir);
      const expectedLoginUiClientId = uiEnvConfig?.PUBLIC_LOGIN_UI_CLIENT_ID?.trim();
      if (component === 'ar-login-ui' && expectedLoginUiClientId) {
        assertLoginUiBuildClientId(uiDir, expectedLoginUiClientId);
      }
      if (uiTool === 'cf') {
        await assertDeployConfigLockProof(options);
        onProgress?.(`  Bundling ${component} for cf...`);
        await prebuildUiWorkerForCf({
          uiDir,
          sourcePackage,
          settings: uiWorkerSettings,
          signal: options.signal,
        });
      }
    }

    onProgress?.('Deploying UI Worker...');

    if (dryRun) {
      onProgress?.(`[DRY RUN] Would deploy ${component} with ${uiTool} deploy`);
      return {
        component,
        projectName: projectName || `${env}-${component}`,
        success: true,
        deployedAt: new Date().toISOString(),
        duration: Date.now() - startTime,
      };
    }

    const uiWorkerName = projectName || `${env}-${component}`;
    await ensureWorkerScriptOwnershipGuard(options, [{ component, workerName: uiWorkerName }]);

    let uiSecretFile: TemporarySecretFile | undefined;
    let outputDirectory: string | undefined;
    let deployedVersionId: string | undefined;
    const uiDeployOptions: DeployOptions = {
      ...options,
      maxRetries,
      retryDelayMs,
    };
    const throttle = makeThrottle(uiDeployOptions);

    try {
      await uiDeployOptions.workerScriptOwnership?.assertBeforeMutation(uiWorkerName);
      uiSecretFile =
        component === 'ar-admin-ui' && adminUiBffSecrets
          ? await createTemporarySecretFile({ ...adminUiBffSecrets })
          : undefined;
      const knownExisting =
        uiDeployOptions.deploymentStrategy !== 'direct' &&
        (await cloudflareWorkerHasActiveDeployment(uiWorkerName, uiDir, uiDeployOptions, throttle));

      if (!knownExisting) {
        outputDirectory = await mkdtemp(join(tmpdir(), 'authrim-ui-wrangler-output-'));
        const directResult = await runWithAdaptiveRetry(
          `Deploying UI Worker ${uiWorkerName}`,
          uiDeployOptions,
          throttle,
          async () => {
            await assertDeployConfigLockProof(uiDeployOptions);
            await uiDeployOptions.workerScriptOwnership?.assertBeforeMutation(uiWorkerName);
            let result: Awaited<ReturnType<typeof runUiWorkerCli>>;
            try {
              result = await runUiWorkerCli({
                tool: uiTool,
                env,
                uiDir,
                command: { kind: 'deploy', secretsFile: uiSecretFile?.path },
                reject: false,
                signal: options.signal,
                commandEnv: {
                  WRANGLER_OUTPUT_FILE_DIRECTORY: outputDirectory!,
                  WRANGLER_LOG: 'log',
                },
              });
            } catch (error) {
              const structuredVersionId = await readVersionIdFromStructuredOutput(
                outputDirectory!,
                ''
              );
              if (structuredVersionId) {
                uiTrafficCommitted = true;
                uiCommittedVersionId = structuredVersionId;
                await uiDeployOptions.workerScriptOwnership?.checkpointCommittedVersion(
                  uiWorkerName,
                  structuredVersionId
                );
                onProgress?.(
                  `  ✓ Adopted committed ${uiWorkerName} deployment ${structuredVersionId} after response loss`
                );
                return { stdout: '', adoptedVersionId: structuredVersionId };
              }
              if (isPostUploadWorkerReadbackNotFound(error, uiWorkerName)) {
                // The upload committed before the readback failed: report it as live even if
                // the recovery below cannot finish, so nothing replays it.
                uiTrafficCommitted = true;
                const adoptedVersionId = await recoverUiWorkerAfterReadbackNotFound(
                  uiWorkerName,
                  uiDir,
                  uiDeployOptions,
                  throttle,
                  (versionId) => {
                    uiCommittedVersionId = versionId;
                  },
                  uiTool
                );
                return { stdout: '', adoptedVersionId };
              }
              if (isProvenPreMutationDeploymentFailure(error) || classifyRetry(error) === 'fatal') {
                throw error;
              }
              throw new NonRetryableDeploymentError(
                `Direct UI deployment outcome is ambiguous for ${uiWorkerName}`
              );
            }
            if (result.exitCode !== 0) {
              const commandError = new Error(
                String(result.stderr || result.stdout || 'Unknown error')
              ) as Error & { stderr?: unknown; stdout?: unknown };
              commandError.stderr = result.stderr;
              commandError.stdout = result.stdout;
              const structuredVersionId = await readVersionIdFromStructuredOutput(
                outputDirectory!,
                result.stdout
              );
              if (structuredVersionId) {
                uiTrafficCommitted = true;
                uiCommittedVersionId = structuredVersionId;
                await uiDeployOptions.workerScriptOwnership?.checkpointCommittedVersion(
                  uiWorkerName,
                  structuredVersionId
                );
                onProgress?.(
                  `  ✓ Adopted committed ${uiWorkerName} deployment ${structuredVersionId} after response loss`
                );
                return { stdout: '', adoptedVersionId: structuredVersionId };
              }
              if (isPostUploadWorkerReadbackNotFound(commandError, uiWorkerName)) {
                uiTrafficCommitted = true;
                const adoptedVersionId = await recoverUiWorkerAfterReadbackNotFound(
                  uiWorkerName,
                  uiDir,
                  uiDeployOptions,
                  throttle,
                  (versionId) => {
                    uiCommittedVersionId = versionId;
                  },
                  uiTool
                );
                return { stdout: '', adoptedVersionId };
              }
              if (
                isProvenPreMutationDeploymentFailure(commandError) ||
                classifyRetry(commandError) === 'fatal'
              ) {
                throw commandError;
              }
              throw new NonRetryableDeploymentError(
                `Direct UI deployment outcome is ambiguous for ${uiWorkerName}`
              );
            }
            uiTrafficCommitted = true;
            await assertDeployConfigLockProofAfterMutation(uiDeployOptions);
            return { stdout: String(result.stdout), adoptedVersionId: undefined };
          }
        );
        deployedVersionId =
          directResult.adoptedVersionId ??
          (await readVersionIdFromStructuredOutput(outputDirectory, directResult.stdout));
        if (!deployedVersionId) {
          throw new Error('Wrangler did not report the deployed UI Cloudflare Version ID');
        }
        if (uiCommittedVersionId !== deployedVersionId) {
          uiCommittedVersionId = deployedVersionId;
          await uiDeployOptions.workerScriptOwnership?.checkpointCommittedVersion(
            uiWorkerName,
            deployedVersionId
          );
        }
      } else {
        outputDirectory = await mkdtemp(join(tmpdir(), 'authrim-ui-wrangler-output-'));
        const uploadResult = await runWithAdaptiveRetry(
          `Uploading UI Worker version ${uiWorkerName}`,
          uiDeployOptions,
          throttle,
          async () => {
            await assertDeployConfigLockProof(uiDeployOptions);
            await uiDeployOptions.workerScriptOwnership?.assertBeforeMutation(uiWorkerName);
            const result = await runUiWorkerCli({
              tool: uiTool,
              env,
              uiDir,
              command: { kind: 'versions upload', secretsFile: uiSecretFile?.path },
              reject: true,
              signal: options.signal,
              commandEnv: { WRANGLER_OUTPUT_FILE_DIRECTORY: outputDirectory! },
            });
            await assertDeployConfigLockProofAfterMutation(uiDeployOptions);
            return result;
          }
        );
        const versionId = await readVersionIdFromStructuredOutput(
          outputDirectory,
          uploadResult.stdout
        );
        if (!versionId) {
          throw new Error('Wrangler did not report the uploaded UI Cloudflare Version ID');
        }
        deployedVersionId = versionId;
        await uiDeployOptions.workerScriptOwnership?.checkpointCommittedVersion(
          uiWorkerName,
          versionId
        );

        await runWithAdaptiveRetry(
          `Validating UI Worker triggers ${uiWorkerName}`,
          uiDeployOptions,
          throttle,
          async () => {
            await assertDeployConfigLockProof(uiDeployOptions);
            return runUiWorkerCli({
              tool: uiTool,
              env,
              uiDir,
              command: { kind: 'triggers deploy', dryRun: true },
              reject: true,
              signal: options.signal,
            });
          }
        );
        await runWithAdaptiveRetry(
          `Promoting UI Worker version ${uiWorkerName}`,
          uiDeployOptions,
          throttle,
          async () => {
            await assertDeployConfigLockProof(uiDeployOptions);
            await uiDeployOptions.workerScriptOwnership?.assertBeforeMutation(uiWorkerName);
            await createWorkerDeploymentReconciled(
              uiWorkerName,
              parseTrafficSpecs([`${versionId}@100%`]),
              uiDeployOptions
            );
            uiTrafficCommitted = true;
            uiCommittedVersionId = versionId;
            await assertDeployConfigLockProofAfterMutation(uiDeployOptions);
          }
        );
        try {
          await runWithAdaptiveRetry(
            `Applying UI Worker triggers ${uiWorkerName}`,
            uiDeployOptions,
            throttle,
            async () => {
              await assertDeployConfigLockProof(uiDeployOptions);
              await uiDeployOptions.workerScriptOwnership?.assertBeforeMutation(uiWorkerName);
              const result = await runUiWorkerCli({
                tool: uiTool,
                env,
                uiDir,
                command: { kind: 'triggers deploy' },
                reject: true,
                signal: options.signal,
              });
              await assertDeployConfigLockProofAfterMutation(uiDeployOptions);
              return result;
            }
          );
        } catch (error) {
          const errorOutput = sanitizeDeploymentErrorMessage(getErrorText(error));
          return {
            component,
            projectName: uiWorkerName,
            success: false,
            trafficCommitted: true,
            cloudflareVersionId: versionId,
            deployedAt: new Date().toISOString(),
            error: `Traffic committed, but UI trigger synchronization failed: ${errorOutput}`,
            duration: Date.now() - startTime,
          };
        }
      }
    } catch (error) {
      const errorOutput = sanitizeDeploymentErrorMessage(getErrorText(error));
      const hint = errorOutput.includes('assets-upload-session')
        ? '\nCloudflare rejected the Workers Static Assets upload session. This is usually an account/API entitlement issue or a transient Cloudflare API failure, not a Svelte build error. Try updating Wrangler and retrying; if it persists, check Workers Static Assets availability for the Cloudflare account.'
        : '';
      onProgress?.(`UI Worker deploy error: ${errorOutput}${hint}`);
      return {
        component,
        projectName: uiWorkerName,
        success: false,
        ...(uiTrafficCommitted
          ? {
              trafficCommitted: true,
              deployedAt: new Date().toISOString(),
              cloudflareVersionId: uiCommittedVersionId,
            }
          : {}),
        error: `${errorOutput}${hint}`,
        duration: Date.now() - startTime,
      };
    } finally {
      await Promise.allSettled([
        uiSecretFile?.cleanup(),
        outputDirectory ? rm(outputDirectory, { recursive: true, force: true }) : undefined,
      ]);
    }

    const cloudflareScriptTag =
      await uiDeployOptions.workerScriptOwnership?.captureAfterMutation(uiWorkerName);
    onProgress?.(`✓ ${component} deployed as UI Worker: ${uiWorkerName}`);

    return {
      component,
      projectName: uiWorkerName,
      success: true,
      deployedAt: new Date().toISOString(),
      cloudflareVersionId: deployedVersionId,
      cloudflareScriptTag,
      duration: Date.now() - startTime,
    };
  } catch (error) {
    // Sanitize error message to prevent path exposure
    const errorMsg = error instanceof Error ? error.message : String(error);
    const sanitizedError = errorMsg.replace(/\/[^\s:]+/g, '[path]').replace(/\\[^\s:]+/g, '[path]');
    return {
      component,
      projectName: projectName || `${env}-${component}`,
      success: false,
      ...(uiTrafficCommitted
        ? {
            trafficCommitted: true,
            deployedAt: new Date().toISOString(),
            cloudflareVersionId: uiCommittedVersionId,
          }
        : {}),
      error: sanitizedError,
      duration: Date.now() - startTime,
    };
  }
}

/** Summary for all UI Worker deployments */
export interface UiWorkersDeploymentSummary {
  results: UiWorkerDeployResult[];
  successCount: number;
  failedCount: number;
}

/**
 * Deploy all enabled UI packages to Cloudflare Workers static assets.
 */
export async function deployAllUiWorkers(
  options: DeployOptions & {
    apiBaseUrl?: string;
    uiEnvPath?: string;
    perComponent?: Partial<
      Record<
        UiWorkerComponent,
        Pick<
          UiWorkerDeployOptions,
          | 'apiBaseUrl'
          | 'projectName'
          | 'runtimeApiBackendUrl'
          | 'uiEnvConfig'
          | 'uiEnvPath'
          | 'serviceBindingName'
          | 'workersDev'
          | 'routes'
          | 'adminUiBffSecrets'
          | 'sourcePackage'
        >
      >
    >;
  },
  enabledComponents: { loginUi: boolean; adminUi: boolean }
): Promise<UiWorkersDeploymentSummary> {
  await assertDeployConfigLockProof(options);
  const results: UiWorkerDeployResult[] = [];

  if (enabledComponents.loginUi) {
    const loginResult = await deployUiWorkerComponent('ar-login-ui', {
      ...options,
      ...(options.perComponent?.['ar-login-ui'] || {}),
    });
    results.push(loginResult);
    if (!loginResult.success && isLocalDiskExhaustionError(loginResult.error)) {
      if (enabledComponents.adminUi) {
        results.push({
          component: 'ar-admin-ui',
          projectName:
            options.perComponent?.['ar-admin-ui']?.projectName ?? `${options.env}-ar-admin-ui`,
          success: false,
          error: 'Skipped because UI deployment stopped after local disk space was exhausted',
          duration: 0,
        });
      }
      return {
        results,
        successCount: 0,
        failedCount: results.length,
      };
    }
  }

  if (enabledComponents.adminUi) {
    const adminResult = await deployUiWorkerComponent('ar-admin-ui', {
      ...options,
      ...(options.perComponent?.['ar-admin-ui'] || {}),
    });
    results.push(adminResult);
  }

  return {
    results,
    successCount: results.filter((r) => r.success).length,
    failedCount: results.filter((r) => !r.success).length,
  };
}

/**
 * Create UI Worker scripts before ar-router is deployed.
 *
 * Cloudflare validates Service Binding targets at deploy time. In multi-tenant
 * mode ar-router binds LOGIN_UI_WORKER/ADMIN_UI_WORKER, while some final UI
 * deployments may also bind back to ar-router. This lightweight first pass
 * breaks that first-deploy cycle; the full UI deployment later overwrites these
 * scripts with the final env, routes, and secrets.
 */
export async function deployUiWorkerBindingTargets(
  options: DeployOptions & {
    apiBaseUrl?: string;
  },
  enabledComponents: { loginUi: boolean; adminUi: boolean }
): Promise<UiWorkersDeploymentSummary> {
  const apiBaseUrl = options.apiBaseUrl || `https://${options.env}-ar-router.workers.dev`;
  const placeholderUiEnv: UiEnvConfig = {
    PUBLIC_API_BASE_URL: apiBaseUrl,
    PUBLIC_AUTHRIM_ISSUER: apiBaseUrl,
    API_BACKEND_URL: DISABLED_API_BACKEND_URL,
  };

  options.onProgress?.('Preparing UI Worker binding targets before router deploy...');

  return deployAllUiWorkers(
    {
      ...options,
      perComponent: {
        'ar-login-ui': {
          apiBaseUrl,
          runtimeApiBackendUrl: DISABLED_API_BACKEND_URL,
          uiEnvConfig: placeholderUiEnv,
          serviceBindingName: undefined,
          workersDev: true,
          routes: [],
        },
        'ar-admin-ui': {
          apiBaseUrl,
          runtimeApiBackendUrl: DISABLED_API_BACKEND_URL,
          uiEnvConfig: placeholderUiEnv,
          serviceBindingName: undefined,
          workersDev: true,
          routes: [],
        },
      },
    },
    enabledComponents
  );
}

export async function deployUiWorker(
  options: DeployOptions & { projectName?: string }
): Promise<UiWorkerDeployResult> {
  return deployUiWorkerComponent('ar-login-ui', options);
}
