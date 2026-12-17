/**
 * Wrangler Configuration Sync Utility
 *
 * Manages synchronization between master wrangler.toml files in .authrim/{env}/wrangler/
 * and the deployment copies in packages/ar-star/wrangler.toml (with [env.xxx] sections).
 *
 * Features:
 * - Detects manual modifications to deployment configs
 * - Protects user edits from being overwritten
 * - Maintains portable master copies in environment directory
 * - Generates [env.xxx] format for Cloudflare's official environment support
 */

import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join, basename } from 'node:path';
import { writePrivateFileAtomically } from './atomic-file.js';
import { getEnvironmentPaths } from './paths.js';
import {
  bootstrapWranglerOptions,
  generateWranglerConfig,
  toToml,
  type ResourceIds,
} from './wrangler.js';
import { serializeCfProjectConfig } from './cf-worker-config.js';
import type { AuthrimConfig } from './config.js';
import { getEnabledComponents, WORKER_COMPONENTS, type WorkerComponent } from './naming.js';
import { getWorkersSubdomain } from './cloudflare.js';
import { loadLockFileAuto, workerDeployToolOfLock, type WorkerDeployTool } from './lock.js';
import {
  assertTokenFamilyIdAppendOnly,
  parseGeneratedTokenFamilyId,
  TOKEN_FAMILY_ID_VAR,
} from './token-family-id.js';
import {
  loadWorkerCapabilityManifests,
  validateGeneratedWorkerCapabilities,
} from './worker-capabilities.js';

// =============================================================================
// Types
// =============================================================================

export interface WranglerSyncOptions {
  /** Base directory */
  baseDir: string;
  /** Environment name */
  env: string;
  /** Packages directory (where ar-* components are) */
  packagesDir: string;
  /** Force overwrite without prompting */
  force?: boolean;
  /** Dry run - don't actually write files */
  dryRun?: boolean;
  /** Progress callback */
  onProgress?: (msg: string) => void;
  /** Optional component subset to sync */
  components?: WorkerComponent[];
}

export interface WranglerSyncResult {
  /** Whether sync completed successfully */
  success: boolean;
  /** Components that were synced */
  synced: string[];
  /** Components where manual edits were detected */
  manualEdits: string[];
  /** Components that were skipped */
  skipped: string[];
  /** Errors encountered */
  errors: string[];
}

export type SyncAction = 'keep' | 'overwrite' | 'backup';

export interface ManualEditCallback {
  (component: string, masterPath: string, deployPath: string): Promise<SyncAction>;
}

export interface WranglerFileStatus {
  component: string;
  masterExists: boolean;
  deployExists: boolean;
  inSync: boolean;
  masterPath: string;
  deployPath: string;
  /** SHA-256 of the package file exactly as it was read for the comparison (when both exist). */
  deployDigest?: string;
}

// =============================================================================
// Utility Functions
// =============================================================================

const DEFAULT_WRANGLER_FILE_MODE = 0o644;

async function readSafeWranglerFileMode(path: string): Promise<number | null> {
  try {
    const metadata = await stat(path);
    if (!metadata.isFile()) {
      throw new Error(`wrangler_config_path_not_regular_file:${path}`);
    }
    // Wrangler configs are non-secret deployment inputs. Preserve existing
    // restrictions without retaining executable or group/other write bits.
    return metadata.mode & 0o777 & DEFAULT_WRANGLER_FILE_MODE;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function writeWranglerFileAtomically(
  path: string,
  content: string,
  sourceModePath?: string
): Promise<void> {
  const targetMode = await readSafeWranglerFileMode(path);
  const sourceMode = sourceModePath ? await readSafeWranglerFileMode(sourceModePath) : null;
  const mode =
    targetMode !== null && sourceMode !== null
      ? targetMode & sourceMode
      : (targetMode ?? sourceMode ?? DEFAULT_WRANGLER_FILE_MODE);
  await writePrivateFileAtomically(path, content, mode);
}

// Atomic rename prevents a crash from publishing a truncated individual file.
// It does not serialize read-merge-write or make a multi-component update a
// transaction. Every caller that reads, merges, writes, or subsequently uses
// package wrangler.toml files must hold the workspace deploy-config lock for
// that entire interval.

/**
 * Normalize TOML content for comparison (remove comments, whitespace variations)
 */
function normalizeToml(content: string): string {
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
    .join('\n');
}

function isTargetEnvLine(line: string, env: string): boolean {
  const trimmed = line.trim();
  return (
    trimmed === `# Environment: ${env}` ||
    trimmed === `[env.${env}]` ||
    trimmed.startsWith(`[env.${env}.`) ||
    trimmed.startsWith(`[[env.${env}.`)
  );
}

function isOtherEnvBoundary(line: string, env: string): boolean {
  const trimmed = line.trim();
  if (trimmed.startsWith('# Environment: ')) {
    return trimmed !== `# Environment: ${env}`;
  }

  const envHeader = trimmed.match(/^\[\[?env\.([a-z0-9-]+)/);
  return !!envHeader && envHeader[1] !== env;
}

export function removeEnvironmentSectionFromToml(
  content: string,
  env: string
): { content: string; removed: boolean } {
  const lines = content.split('\n');
  const kept: string[] = [];
  let skipping = false;
  let removed = false;

  for (const line of lines) {
    if (!skipping && isTargetEnvLine(line, env)) {
      skipping = true;
      removed = true;
      continue;
    }

    if (skipping) {
      if (isOtherEnvBoundary(line, env)) {
        skipping = false;
        kept.push(line);
      }
      continue;
    }

    kept.push(line);
  }

  const normalized = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trimEnd();
  return {
    content: normalized.length > 0 ? normalized + '\n' : '',
    removed,
  };
}

export function extractEnvironmentSectionFromToml(content: string, env: string): string {
  const lines = content.split('\n');
  const section: string[] = [];
  let collecting = false;

  for (const line of lines) {
    if (!collecting && isTargetEnvLine(line, env)) {
      collecting = true;
    }

    if (collecting) {
      if (section.length > 0 && isOtherEnvBoundary(line, env)) {
        break;
      }
      section.push(line);
    }
  }

  return section.join('\n').trimEnd();
}

function findFirstEnvironmentBoundary(lines: string[]): number {
  return lines.findIndex((line) => {
    const trimmed = line.trim();
    return trimmed.startsWith('# Environment: ') || /^\[\[?env\.[a-z0-9-]+/.test(trimmed);
  });
}

function extractTopLevelPreamble(content: string): string {
  const lines = content.split('\n');
  const boundary = findFirstEnvironmentBoundary(lines);
  return (boundary === -1 ? lines : lines.slice(0, boundary)).join('\n').trimEnd();
}

function extractEnvironmentSections(content: string): string {
  const lines = content.split('\n');
  const boundary = findFirstEnvironmentBoundary(lines);
  return boundary === -1 ? '' : lines.slice(boundary).join('\n').trim();
}

export function mergeEnvironmentSectionIntoToml(
  deployContent: string,
  masterContent: string,
  env: string
): string {
  // Generated top-level settings (especially the complete Durable Object
  // migration history) must advance together with the target environment.
  // Other environment sections remain byte-for-byte from the deploy copy.
  const masterPreamble = extractTopLevelPreamble(masterContent);
  const withoutTargetEnv = removeEnvironmentSectionFromToml(deployContent, env).content;
  const otherEnvironmentSections = extractEnvironmentSections(withoutTargetEnv);
  const targetSection = extractEnvironmentSectionFromToml(masterContent, env).trim();
  return (
    [masterPreamble, otherEnvironmentSections, targetSection].filter(Boolean).join('\n\n') + '\n'
  );
}

/**
 * Get the master wrangler.toml path for a component
 */
export function getMasterWranglerPath(
  envPaths: ReturnType<typeof getEnvironmentPaths>,
  component: string
): string {
  return join(envPaths.wrangler, `${component}.toml`);
}

/** Master copy of a component's cf configuration for this environment. */
export function getMasterCfConfigPath(
  envPaths: ReturnType<typeof getEnvironmentPaths>,
  component: string
): string {
  return join(envPaths.wrangler, `${component}.cf.json`);
}

/**
 * Get the deploy wrangler.toml path for a component
 *
 * Returns the unified wrangler.toml path (not environment-specific).
 * Environment-specific settings are defined within [env.xxx] sections.
 */
export function getDeployWranglerPath(packagesDir: string, component: string): string {
  return join(packagesDir, component, 'wrangler.toml');
}

function getWranglerComponentsForConfig(config: AuthrimConfig): WorkerComponent[] {
  return Array.from(getEnabledComponents(config.components));
}

// =============================================================================
// Status Check
// =============================================================================

/**
 * Check the sync status of all wrangler configs
 *
 * Note: With the new [env.xxx] format, comparison checks if the environment section
 * in the deploy file matches the master config content.
 */
export async function checkWranglerStatus(
  options: Pick<WranglerSyncOptions, 'baseDir' | 'env' | 'packagesDir' | 'components'>
): Promise<WranglerFileStatus[]> {
  const { baseDir, env, packagesDir } = options;
  const envPaths = getEnvironmentPaths({ baseDir, env });
  const results: WranglerFileStatus[] = [];

  for (const component of options.components ?? WORKER_COMPONENTS) {
    const masterPath = getMasterWranglerPath(envPaths, component);
    const deployPath = getDeployWranglerPath(packagesDir, component);

    const masterExists = existsSync(masterPath);
    const deployExists = existsSync(deployPath);

    let inSync = true;
    let deployDigest: string | undefined;
    if (masterExists && deployExists) {
      const masterContent = await readFile(masterPath, 'utf-8');
      const deployContent = await readFile(deployPath, 'utf-8');
      deployDigest = createHash('sha256').update(deployContent).digest('hex');
      // The selected environment and generated top-level settings are both deployment inputs.
      // Other environment sections intentionally remain independent in the shared package file.
      inSync =
        normalizeToml(extractTopLevelPreamble(masterContent)) ===
          normalizeToml(extractTopLevelPreamble(deployContent)) &&
        normalizeToml(extractEnvironmentSectionFromToml(masterContent, env)) ===
          normalizeToml(extractEnvironmentSectionFromToml(deployContent, env));
    } else if (masterExists !== deployExists) {
      inSync = false;
    }

    results.push({
      component,
      masterExists,
      deployExists,
      inSync,
      masterPath,
      deployPath,
      ...(deployDigest ? { deployDigest } : {}),
    });
  }

  return results;
}

// =============================================================================
// Generate and Save Master Configs
// =============================================================================

/**
 * Generate and save master wrangler.toml files to .authrim/{env}/wrangler/
 */
export async function saveMasterWranglerConfigs(
  config: AuthrimConfig,
  resourceIds: ResourceIds,
  options: Pick<WranglerSyncOptions, 'baseDir' | 'env' | 'dryRun' | 'onProgress'> & {
    includeDurableObjectMigrations?: boolean;
    components?: WorkerComponent[];
    validateCapabilities?: boolean;
    capabilityManifestBaseDir?: string;
    placementModeByComponent?: Partial<Record<WorkerComponent, 'off' | 'smart'>>;
    /**
     * The CLI that will deploy these settings, when the environment's lock cannot say yet: a new
     * environment's lock is saved only after its settings are written.
     */
    workerDeployTool?: WorkerDeployTool;
  }
): Promise<{ success: boolean; files: string[]; errors: string[] }> {
  const { baseDir, env, dryRun, onProgress, includeDurableObjectMigrations } = options;
  const envPaths = getEnvironmentPaths({ baseDir, env });
  const files: string[] = [];
  const errors: string[] = [];

  // Create wrangler directory
  if (!dryRun) {
    await mkdir(envPaths.wrangler, { recursive: true });
  }
  // An environment switched to cf deploys from the cf form, so failing to write it is an error
  // there, reported before anything is deployed.
  const cfRequired =
    !dryRun &&
    (options.workerDeployTool ??
      workerDeployToolOfLock((await loadLockFileAuto(baseDir, env)).lock)) === 'cf';

  // Get workers.dev subdomain for CORS configuration
  // Workers.dev URLs must be in format: {name}.{subdomain}.workers.dev
  const workersSubdomain = await getWorkersSubdomain();

  const configuredComponents = getWranglerComponentsForConfig(config);
  const components = options.components
    ? options.components.filter((component) => configuredComponents.includes(component))
    : configuredComponents;

  const capabilityManifests = new Map();
  if (options.validateCapabilities !== false) {
    try {
      for (const manifest of await loadWorkerCapabilityManifests({
        baseDir: options.capabilityManifestBaseDir ?? baseDir,
        components,
      })) {
        capabilityManifests.set(manifest.component, manifest);
      }
    } catch (error) {
      return {
        success: false,
        files,
        errors: [error instanceof Error ? error.message : String(error)],
      };
    }
  }

  for (const component of components) {
    try {
      const wranglerConfig = generateWranglerConfig(
        component,
        config,
        resourceIds,
        workersSubdomain ?? undefined,
        {
          includeDurableObjectMigrations,
          placementMode: options.placementModeByComponent?.[component],
        }
      );
      if (options.validateCapabilities !== false) {
        const capabilityManifest = capabilityManifests.get(component);
        if (!capabilityManifest) {
          throw new Error(`worker_capability_manifest_missing:${component}`);
        }
        validateGeneratedWorkerCapabilities({
          compiled: capabilityManifest,
          config: wranglerConfig,
        });
      }
      // Generate TOML with [env.{env}] section format
      const tomlContent = toToml(wranglerConfig, env);
      const masterPath = getMasterWranglerPath(envPaths, component);
      // The family ids emitted before may only be appended to (token_family_id_mismatch).
      if (existsSync(masterPath)) {
        assertTokenFamilyIdAppendOnly(
          parseGeneratedTokenFamilyId(await readFile(masterPath, 'utf-8'), env),
          wranglerConfig.vars[TOKEN_FAMILY_ID_VAR]
        );
      }

      if (!dryRun) {
        await writeWranglerFileAtomically(masterPath, tomlContent);
        onProgress?.(`  Saved ${component}.toml`);
      } else {
        onProgress?.(`  Would save ${component}.toml`);
      }
      files.push(masterPath);
      // The same settings in the form the cf CLI deploys from, kept beside the master TOML. Only an
      // environment switched to cf reads it, so a setting cf cannot express must not fail the
      // generation for the others. A copy from an earlier run is removed; one that cannot be
      // removed names another TOML than this one, and a cf deployment refuses it.
      if (!dryRun) {
        const cfConfigPath = getMasterCfConfigPath(envPaths, component);
        try {
          await writeWranglerFileAtomically(
            cfConfigPath,
            serializeCfProjectConfig(wranglerConfig, tomlContent)
          );
        } catch (error) {
          // Best effort: failing to remove it is no reason to fail either.
          await rm(cfConfigPath, { force: true }).catch(() => undefined);
          if (cfRequired) throw error;
          onProgress?.(
            `  ${component}: cf configuration not written (${error instanceof Error ? error.message : String(error)})`
          );
        }
      }
    } catch (error) {
      errors.push(`${component}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  return { success: errors.length === 0, files, errors };
}

// =============================================================================
// First-deployment (bootstrap) configurations
// =============================================================================

/** The file a first deployment gives Wrangler for a Worker deployed before its targets exist. */
export const BOOTSTRAP_WRANGLER_CONFIG_FILE = 'wrangler.bootstrap.toml';

/** Workers that a first deployment uploads once without the bindings whose targets come later. */
export const BOOTSTRAP_WORKER_COMPONENTS = [
  'ar-control',
  'ar-auth',
  'ar-bridge',
  'ar-vc',
] as const satisfies readonly WorkerComponent[];

type BootstrapWorkerComponent = (typeof BOOTSTRAP_WORKER_COMPONENTS)[number];

/** Where the cf form of a Worker's bootstrap configuration is kept, beside the master files. */
export function getMasterCfBootstrapConfigPath(
  envPaths: ReturnType<typeof getEnvironmentPaths>,
  component: string
): string {
  return join(envPaths.wrangler, `${component}.bootstrap.cf.json`);
}

/**
 * Write the bootstrap configuration of each listed Worker that has one: `wrangler.bootstrap.toml`
 * in its package, and the same settings in the form the cf CLI deploys from beside the master
 * files.
 *
 * They are deploy artifacts, written again from the current settings on every deployment so that
 * an interrupted first deployment never resumes with an older set of bindings. As with the full
 * configuration, only an environment switched to cf needs the cf form: elsewhere a setting cf
 * cannot express leaves it out instead of failing the deployment.
 */
export async function writeBootstrapWorkerConfigs(input: {
  baseDir: string;
  env: string;
  packagesDir: string;
  config: AuthrimConfig;
  resourceIds: ResourceIds;
  workersSubdomain?: string;
  components: readonly WorkerComponent[];
}): Promise<void> {
  const envPaths = getEnvironmentPaths({ baseDir: input.baseDir, env: input.env });
  const cfRequired =
    workerDeployToolOfLock((await loadLockFileAuto(input.baseDir, input.env)).lock) === 'cf';
  for (const component of BOOTSTRAP_WORKER_COMPONENTS) {
    if (!input.components.includes(component)) continue;
    const componentDir = join(input.packagesDir, component);
    if (!existsSync(componentDir)) continue;
    const bootstrapConfig = generateWranglerConfig(
      component,
      input.config,
      input.resourceIds,
      input.workersSubdomain,
      bootstrapWranglerOptions(component satisfies BootstrapWorkerComponent)
    );
    const tomlContent = toToml(bootstrapConfig, input.env);
    await writePrivateFileAtomically(
      join(componentDir, BOOTSTRAP_WRANGLER_CONFIG_FILE),
      tomlContent,
      0o644
    );
    const cfConfigPath = getMasterCfBootstrapConfigPath(envPaths, component);
    try {
      await mkdir(envPaths.wrangler, { recursive: true });
      await writeWranglerFileAtomically(
        cfConfigPath,
        serializeCfProjectConfig(bootstrapConfig, tomlContent)
      );
    } catch (error) {
      // A copy from an earlier run names another TOML than this one; a cf deployment refuses it.
      await rm(cfConfigPath, { force: true }).catch(() => undefined);
      if (cfRequired) throw error;
    }
  }
}

// =============================================================================
// Sync to Deploy Location
// =============================================================================

/**
 * Sync master wrangler configs to deployment locations
 *
 * This copies from .authrim/{env}/wrangler/ to packages/ar-star/wrangler.toml
 * while detecting and protecting manual edits.
 *
 * With the new [env.xxx] format, each deploy file contains environment-specific
 * sections, allowing multiple environments to coexist in a single wrangler.toml.
 */
export async function syncWranglerConfigs(
  options: WranglerSyncOptions,
  onManualEdit?: ManualEditCallback
): Promise<WranglerSyncResult> {
  const { baseDir, env, packagesDir, force, dryRun, onProgress } = options;
  const envPaths = getEnvironmentPaths({ baseDir, env });

  const result: WranglerSyncResult = {
    success: true,
    synced: [],
    manualEdits: [],
    skipped: [],
    errors: [],
  };

  // Check if master wrangler directory exists
  if (!existsSync(envPaths.wrangler)) {
    result.errors.push('Master wrangler directory not found. Run init first.');
    result.success = false;
    return result;
  }

  const components = options.components ?? WORKER_COMPONENTS;
  for (const component of components) {
    const masterPath = getMasterWranglerPath(envPaths, component);
    const deployPath = getDeployWranglerPath(packagesDir, component);
    const componentDir = join(packagesDir, component);

    // Skip if component directory doesn't exist
    if (!existsSync(componentDir)) {
      result.skipped.push(component);
      continue;
    }

    // Skip if master doesn't exist
    if (!existsSync(masterPath)) {
      result.skipped.push(component);
      continue;
    }

    try {
      const masterContent = await readFile(masterPath, 'utf-8');

      // Check if deploy file exists and is different
      let nextDeployContent = masterContent;
      if (existsSync(deployPath)) {
        const deployContent = await readFile(deployPath, 'utf-8');
        const masterNormalized = normalizeToml(masterContent);
        const deployNormalized = normalizeToml(
          extractEnvironmentSectionFromToml(deployContent, env)
        );
        nextDeployContent = mergeEnvironmentSectionIntoToml(deployContent, masterContent, env);

        if (masterNormalized === deployNormalized) {
          // Already in sync
          result.synced.push(component);
          continue;
        }

        // Manual edit detected
        result.manualEdits.push(component);

        if (!force && onManualEdit) {
          const action = await onManualEdit(component, masterPath, deployPath);

          switch (action) {
            case 'keep':
              onProgress?.(`  ${component}: Keeping manual changes`);
              continue;

            case 'backup':
              if (!dryRun) {
                const backupPath = deployPath + '.backup';
                await writeWranglerFileAtomically(backupPath, deployContent, deployPath);
                onProgress?.(`  ${component}: Backed up to ${basename(backupPath)}`);
              }
              // Fall through to overwrite
              break;

            case 'overwrite':
              // Continue to overwrite
              break;
          }
        }
      }

      // Write master content to deploy location
      if (!dryRun) {
        await writeWranglerFileAtomically(deployPath, nextDeployContent, masterPath);
        onProgress?.(`  ${component}: Synced to wrangler.toml`);
      } else {
        onProgress?.(`  ${component}: Would sync to wrangler.toml`);
      }
      result.synced.push(component);
    } catch (error) {
      result.errors.push(`${component}: ${error instanceof Error ? error.message : String(error)}`);
      result.success = false;
    }
  }

  return result;
}

// =============================================================================
// Backup and Restore
// =============================================================================

/**
 * Backup deploy wrangler configs before sync
 */
export async function backupDeployConfigs(
  options: Pick<WranglerSyncOptions, 'env' | 'packagesDir' | 'onProgress'>
): Promise<string[]> {
  const { packagesDir, onProgress } = options;
  const backedUp: string[] = [];

  for (const component of WORKER_COMPONENTS) {
    const deployPath = getDeployWranglerPath(packagesDir, component);

    if (existsSync(deployPath)) {
      const content = await readFile(deployPath, 'utf-8');
      const backupPath = deployPath + '.backup';
      await writeWranglerFileAtomically(backupPath, content, deployPath);
      backedUp.push(component);
      onProgress?.(`  Backed up ${component}/wrangler.toml`);
    }
  }

  return backedUp;
}

/**
 * Restore deploy wrangler configs from backup
 */
export async function restoreDeployConfigs(
  options: Pick<WranglerSyncOptions, 'env' | 'packagesDir' | 'onProgress'>
): Promise<string[]> {
  const { packagesDir, onProgress } = options;
  const restored: string[] = [];

  for (const component of WORKER_COMPONENTS) {
    const deployPath = getDeployWranglerPath(packagesDir, component);
    const backupPath = deployPath + '.backup';

    if (existsSync(backupPath)) {
      const content = await readFile(backupPath, 'utf-8');
      await writeWranglerFileAtomically(deployPath, content, backupPath);
      restored.push(component);
      onProgress?.(`  Restored ${component}/wrangler.toml`);
    }
  }

  return restored;
}
