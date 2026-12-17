/**
 * Deploying a core Worker with the cf CLI instead of Wrangler.
 *
 * An environment is switched to cf by a record in its lock (`workerDeploy.tool`); every other
 * environment keeps deploying with Wrangler. The switch is one-way for a Worker with Durable
 * Objects: once cf has deployed it, Cloudflare refuses a later `wrangler.toml` deployment
 * (`provisioned_class_missing_from_config`).
 *
 * cf has no `--config`, `--env` or `--var`. It evaluates the `cloudflare.config.ts` beside the
 * Worker, which returns `cloudflare.<environment>.json` for the environment given as `--mode`
 * (see `cf-worker-config.ts`). Setup writes those files into the package right before each cf
 * command, from the master copy generated with the master `wrangler.toml`; the caller holds the
 * workspace deploy-config lock, as it does for the package's `wrangler.toml`.
 *
 * A first deployment uploads some Workers from a bootstrap configuration first. Setup keeps the
 * cf form of that one beside the master files too; no other configuration file can be selected.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import {
  cfChildEnv,
  cfInstalled,
  cloudflareCli,
  resolveCfEntry,
  type CloudflareCli,
} from './cf-cli.js';
import {
  CF_CONFIG_LOADER_SOURCE,
  cfConfigSourceDigest,
  cfEnvironmentConfigFileName,
  cfWranglerBuildConfigSource,
  toCfUiWorkerConfig,
  UI_WORKER_ASSETS_DIRECTORY,
  type CfProjectConfig,
} from './cf-worker-config.js';
import {
  loadLockFileAuto,
  saveLockFile,
  withEnvironmentOperationForEnvironment,
  workerDeployToolOfLock,
  type WorkerDeployTool,
} from './lock.js';
import { MANAGED_WORKER_DEPLOY_BUILD_COMMAND } from './managed-worker-deploy.js';
import { CORE_WORKER_COMPONENTS, getWorkerName, type WorkerComponent } from './naming.js';
import { getEnvironmentPaths } from './paths.js';
import type { UiWorkersWranglerOptions } from './wrangler.js';
import {
  BOOTSTRAP_WORKER_COMPONENTS,
  BOOTSTRAP_WRANGLER_CONFIG_FILE,
  getMasterCfBootstrapConfigPath,
  getMasterCfConfigPath,
  getMasterWranglerPath,
  writeWranglerFileAtomically,
} from './wrangler-sync.js';

export { workerDeployToolOfLock, type WorkerDeployTool };

export const CF_CONFIG_LOADER_FILE = 'cloudflare.config.ts';
export const CF_WRANGLER_BUILD_CONFIG_FILE = 'wrangler.config.ts';

/** A variable name both forms read the same way (the rule `toCfWorkerConfig` applies). */
const BARE_VAR_NAME = /^[A-Za-z0-9_-]+$/u;

/**
 * The CLI that deploys this environment's Workers (core and UI): what the environment's lock records, and
 * nothing else. A caller cannot choose cf for one run, because a cf deployment that the lock does
 * not record would leave the next run deploying with Wrangler, which Cloudflare then refuses. An
 * environment without a lock deploys with Wrangler.
 */
export async function resolveWorkerDeployTool(options: {
  rootDir: string;
  env: string;
}): Promise<WorkerDeployTool> {
  const { lock } = await loadLockFileAuto(options.rootDir, options.env);
  return workerDeployToolOfLock(lock);
}

export interface CfWorkerDeployInput {
  rootDir: string;
  env: string;
  component: WorkerComponent;
  /**
   * Deploy the Worker's bootstrap configuration (a first deployment, before the targets of some
   * bindings exist) instead of its full one: the `wrangler.bootstrap.toml` of its package.
   */
  bootstrapConfigFile?: string;
}

/**
 * The bootstrap configuration a deployment selected with `configFile`, for cf. cf has no
 * `--config`, so only the file Setup itself writes for a first deployment can be honoured: its cf
 * form is kept beside the master files. Any other file is refused.
 */
export function cfBootstrapConfigFile(
  packageDir: string,
  component: WorkerComponent,
  configFile: string | undefined
): string | undefined {
  if (configFile === undefined) return undefined;
  const selected = resolve(packageDir, configFile);
  if (
    selected !== resolve(packageDir, BOOTSTRAP_WRANGLER_CONFIG_FILE) ||
    !(BOOTSTRAP_WORKER_COMPONENTS as readonly WorkerComponent[]).includes(component)
  ) {
    throw new Error(`cf_worker_deploy_config_file_unsupported:${component}`);
  }
  return selected;
}

async function readMasterFile(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

/**
 * The Durable Object code update precondition of a cf deployment: the document about to be sent
 * for `<env>-ar-lib-core` must carry the immediate strategy (`unsafe.metadata.code_update_strategy`,
 * which cf overlays onto the upload metadata). Fail closed before anything is uploaded.
 */
export function assertCfCodeUpdateStrategy(
  component: WorkerComponent,
  document: CfProjectConfig
): void {
  if (component !== 'ar-lib-core') return;
  if (document.worker.unsafe?.metadata?.code_update_strategy?.mode !== 'immediate') {
    throw new Error(`cf_worker_code_update_strategy_missing:${component}`);
  }
}

/**
 * The master cf document of a Worker, checked against the master `wrangler.toml` it must have been
 * generated with (for a bootstrap deployment: the bootstrap document, against the package's
 * `wrangler.bootstrap.toml`). Reads only; throws before anything is written or deployed.
 */
export async function readCfWorkerDeployDocument(
  input: CfWorkerDeployInput
): Promise<CfProjectConfig> {
  const envPaths = getEnvironmentPaths({ baseDir: input.rootDir, env: input.env });
  const [wranglerToml, document] = await Promise.all(
    input.bootstrapConfigFile === undefined
      ? [
          readMasterFile(getMasterWranglerPath(envPaths, input.component)),
          readMasterFile(getMasterCfConfigPath(envPaths, input.component)),
        ]
      : [
          readMasterFile(input.bootstrapConfigFile),
          readMasterFile(getMasterCfBootstrapConfigPath(envPaths, input.component)),
        ]
  );
  // Missing: the settings hold something cf cannot express, or an older Setup generated them.
  if (wranglerToml === undefined || document === undefined) {
    throw new Error(`cf_worker_config_missing:${input.component}`);
  }
  let parsed: CfProjectConfig;
  try {
    parsed = JSON.parse(document) as CfProjectConfig;
  } catch {
    throw new Error(`cf_worker_config_invalid:${input.component}`);
  }
  if (
    parsed === null ||
    typeof parsed !== 'object' ||
    parsed.worker === null ||
    typeof parsed.worker !== 'object' ||
    parsed.worker.env === null ||
    typeof parsed.worker.env !== 'object'
  ) {
    throw new Error(`cf_worker_config_invalid:${input.component}`);
  }
  if (parsed.generatedFrom?.wranglerTomlSha256 !== cfConfigSourceDigest(wranglerToml)) {
    throw new Error(`cf_worker_config_stale:${input.component}`);
  }
  if (parsed.worker.name !== getWorkerName(input.env, input.component)) {
    throw new Error(`cf_worker_config_name_mismatch:${input.component}`);
  }
  assertCfCodeUpdateStrategy(input.component, parsed);
  return parsed;
}

/** `--var` of a Wrangler deployment: plain-text variables that replace the generated ones. */
function withVarOverrides(
  document: CfProjectConfig,
  vars: Readonly<Record<string, string>> | undefined
): CfProjectConfig {
  if (!vars || Object.keys(vars).length === 0) return document;
  const env = new Map(Object.entries(document.worker.env));
  for (const [name, value] of Object.entries(vars)) {
    if (!BARE_VAR_NAME.test(name)) throw new Error(`cf_worker_config_unsupported_var_name:${name}`);
    const existing = env.get(name);
    if (existing && existing.type !== 'text') {
      throw new Error(`cf_worker_config_var_replaces_binding:${name}`);
    }
    env.set(name, { type: 'text', value });
  }
  return { ...document, worker: { ...document.worker, env: Object.fromEntries(env) } };
}

/**
 * cf looks for Wrangler (which it builds with) only in the package's own `node_modules`, and only
 * when the package's `package.json` names it. An install that hoists dependencies to the workspace
 * root leaves nothing there, so link the Wrangler the package resolves.
 */
async function ensurePackageLocalWrangler(packageDir: string, component: string): Promise<void> {
  const local = join(packageDir, 'node_modules', 'wrangler');
  if (existsSync(join(local, 'package.json'))) return;
  let installed: string;
  try {
    installed = dirname(
      createRequire(join(packageDir, 'package.json')).resolve('wrangler/package.json')
    );
  } catch {
    throw new Error(`cf_worker_build_tool_not_installed:${component}`);
  }
  await mkdir(dirname(local), { recursive: true });
  // A link left by an earlier install that no longer leads anywhere.
  await rm(local, { force: true });
  try {
    await symlink(installed, local, 'junction');
  } catch (error) {
    // Another deployment of the same checkout linked it first.
    if (!existsSync(join(local, 'package.json'))) throw error;
  }
}

/**
 * Write what a cf command reads into the Worker's package: the loader, this environment's
 * document (with `vars` applied) and the build settings. Returns the document's file name, which
 * the managed-deploy ticket binds to. Nothing is written when the master copy is missing or stale.
 */
export async function stageCfWorkerDeployFiles(
  input: CfWorkerDeployInput & {
    packageDir: string;
    vars?: Readonly<Record<string, string>>;
  }
): Promise<{ configFile: string }> {
  const configFile = cfEnvironmentConfigFileName(input.env);
  const document = withVarOverrides(await readCfWorkerDeployDocument(input), input.vars);
  await ensurePackageLocalWrangler(input.packageDir, input.component);
  await writeWranglerFileAtomically(
    join(input.packageDir, CF_CONFIG_LOADER_FILE),
    CF_CONFIG_LOADER_SOURCE
  );
  await writeWranglerFileAtomically(
    join(input.packageDir, CF_WRANGLER_BUILD_CONFIG_FILE),
    cfWranglerBuildConfigSource({
      command: MANAGED_WORKER_DEPLOY_BUILD_COMMAND,
      minify: true,
      uploadSourceMaps: true,
    })
  );
  await writeWranglerFileAtomically(
    join(input.packageDir, configFile),
    `${JSON.stringify(document, null, 2)}\n`
  );
  return { configFile };
}

/**
 * Write what the cf commands of a UI Worker read into its package: the loader, this
 * environment's document and the build settings (where the adapter wrote the static assets).
 *
 * Unlike a core Worker's, the document has no master copy: a UI Worker's settings are made for
 * each deployment from the same options as its `wrangler.toml`.
 */
export async function stageCfUiWorkerDeployFiles(input: {
  packageDir: string;
  /** The package's name, for an error that names it. */
  sourcePackage: string;
  settings: UiWorkersWranglerOptions;
}): Promise<{ configFile: string }> {
  const configFile = cfEnvironmentConfigFileName(input.settings.env);
  const document: CfProjectConfig = { worker: toCfUiWorkerConfig(input.settings) };
  await ensurePackageLocalWrangler(input.packageDir, input.sourcePackage);
  await writeWranglerFileAtomically(
    join(input.packageDir, CF_CONFIG_LOADER_FILE),
    CF_CONFIG_LOADER_SOURCE
  );
  await writeWranglerFileAtomically(
    join(input.packageDir, CF_WRANGLER_BUILD_CONFIG_FILE),
    cfWranglerBuildConfigSource({
      assetsDirectory: UI_WORKER_ASSETS_DIRECTORY,
      minify: true,
      uploadSourceMaps: true,
    })
  );
  await writeWranglerFileAtomically(
    join(input.packageDir, configFile),
    `${JSON.stringify(document, null, 2)}\n`
  );
  return { configFile };
}

/** Where Wrangler writes the Build Output that a `--prebuilt` cf command deploys. */
export const CF_BUILD_OUTPUT_DIRECTORY = '.cloudflare/output';

/**
 * Remove the Build Output a cf deployment left in a package.
 *
 * Wrangler refuses to deploy a package that holds one, even with `--config wrangler.toml`: it
 * takes the package for a cf project. One checkout deploys several environments, so a Wrangler
 * deployment has to clear what a cf deployment of another environment (or of this one, before it
 * was switched back) built there. The directory is only ever a build product.
 */
export async function removeCfBuildOutput(packageDir: string): Promise<void> {
  await rm(join(packageDir, CF_BUILD_OUTPUT_DIRECTORY), { recursive: true, force: true });
}

/**
 * How to bundle a package into the Build Output that `--prebuilt` cf commands deploy.
 *
 * This is the program cf itself starts for a build (Wrangler's `cf-wrangler.js build`). Setup
 * starts it directly for a UI Worker because `cf build`, and every cf command that builds, first
 * looks for a framework in the package: it finds SvelteKit and runs `vite build` again, without
 * the environment Setup built the UI with, and then finds no Build Output. Building once here and
 * passing `--prebuilt` deploys exactly the UI that Setup built and checked.
 */
export function cfPrebuildInvocation(
  packageDir: string,
  env: string
): { file: string; args: string[]; env: Record<string, string | undefined> } {
  cfEnvironmentConfigFileName(env);
  return {
    file: process.execPath,
    args: [
      join(packageDir, 'node_modules', 'wrangler', 'bin', 'cf-wrangler.js'),
      'build',
      '--mode',
      env,
    ],
    env: cfChildEnv(process.env, {}),
  };
}

export type CfWorkerCommand = (
  | { kind: 'deploy' | 'versions create'; secretsFile?: string }
  | { kind: 'triggers deploy'; dryRun?: boolean }
) & {
  /** Deploy the Build Output already in the package instead of building (`cfPrebuildInvocation`). */
  prebuilt?: boolean;
};

/** Arguments of the cf command that stands in for a Wrangler deployment command. */
export function cfWorkerCommandArgs(env: string, command: CfWorkerCommand): string[] {
  // Validates the name as well: it becomes the mode the loader selects the document with.
  cfEnvironmentConfigFileName(env);
  const prebuilt = command.prebuilt ? ['--prebuilt'] : [];
  switch (command.kind) {
    case 'deploy':
      return [
        'deploy',
        ...prebuilt,
        '--mode',
        env,
        // Setup provisions every resource itself; cf must never create one for a binding.
        '--provision=false',
        ...(command.secretsFile ? ['--secrets-file', command.secretsFile] : []),
      ];
    case 'versions create':
      return [
        'workers',
        'versions',
        'create',
        ...prebuilt,
        '--mode',
        env,
        ...(command.secretsFile ? ['--secrets-file', command.secretsFile] : []),
      ];
    case 'triggers deploy':
      return [
        'workers',
        'triggers',
        'deploy',
        ...prebuilt,
        '--mode',
        env,
        ...(command.dryRun ? ['--dry-run'] : []),
      ];
  }
}

/** How to start the pinned cf for a Worker command: the program, its arguments and environment. */
export function cfWorkerCommandInvocation(
  env: string,
  command: CfWorkerCommand,
  extraEnv: Readonly<Record<string, string>> = {}
): { file: string; args: string[]; env: Record<string, string | undefined> } {
  const childEnv = cfChildEnv(process.env, { ...extraEnv });
  // cf deploys to the Worker this variable names instead of the one in the document. Setup has
  // checked ownership, the lease and the ticket for the document's Worker only.
  // Environment names are not case-sensitive on Windows.
  for (const name of Object.keys(childEnv)) {
    if (name.toUpperCase() === 'CLOUDFLARE_CI_OVERRIDE_WORKER_NAME') delete childEnv[name];
  }
  return {
    file: process.execPath,
    args: [resolveCfEntry(), ...cfWorkerCommandArgs(env, command)],
    env: childEnv,
  };
}

export interface WorkerDeployToolSwitch {
  previous: WorkerDeployTool;
  current: WorkerDeployTool;
  changed: boolean;
  /** Deployed core Workers whose cf settings are not ready yet, with the reason. */
  notReady: Array<{ component: WorkerComponent; reason: string }>;
}

/**
 * A new environment's lock, recording the CLI that deploys its Workers.
 *
 * A new environment deploys with cf from its first deployment, when cf can run here. It keeps
 * Wrangler where cf is not installed (cf is an optional dependency that package managers skip on
 * a Node.js version it does not support), where the operator chose Wrangler with
 * `AUTHRIM_CLOUDFLARE_CLI=wrangler`, and for an environment name cf cannot take as a mode.
 * A lock that already exists is never changed here: an environment keeps the CLI it has.
 */
export function withNewEnvironmentWorkerDeploy<T extends { env: string; workerDeploy?: unknown }>(
  lock: T,
  options: { now?: Date; cli?: CloudflareCli; cfAvailable?: () => boolean } = {}
): T {
  if (lock.workerDeploy !== undefined) return lock;
  if ((options.cli ?? cloudflareCli()) !== 'cf') return lock;
  // cf mode with the operator's own API token runs without cf; such an environment keeps Wrangler.
  if (!(options.cfAvailable ?? cfInstalled)()) return lock;
  try {
    cfEnvironmentConfigFileName(lock.env);
  } catch {
    return lock;
  }
  return {
    ...lock,
    workerDeploy: { tool: 'cf', switchedAt: (options.now ?? new Date()).toISOString() },
  };
}

/**
 * Record which CLI deploys an environment's Workers. Deploys nothing: the next deployment
 * uses the recorded CLI.
 *
 * An environment that is not deployed yet can be recorded too: its first deployment then uses
 * cf from the start. Switching back is recorded as asked, but Cloudflare refuses a
 * `wrangler.toml` deployment of a Worker with Durable Objects that cf has deployed.
 */
export async function switchWorkerDeployTool(input: {
  baseDir: string;
  env: string;
  tool: WorkerDeployTool;
  now?: Date;
}): Promise<WorkerDeployToolSwitch> {
  return withEnvironmentOperationForEnvironment(
    {
      baseDir: input.baseDir,
      env: input.env,
      operation: 'worker-deploy-tool',
      requireExisting: true,
    },
    async (operation) => {
      const lock = operation.lock!;
      const previous = workerDeployToolOfLock(lock);
      const deployed = CORE_WORKER_COMPONENTS.filter(
        (component) => lock.workers?.[component] !== undefined
      );
      if (input.tool === 'cf') {
        // The environment name becomes the mode cf selects the settings with.
        cfEnvironmentConfigFileName(input.env);
        resolveCfEntry();
      }
      const notReady: WorkerDeployToolSwitch['notReady'] = [];
      if (input.tool === 'cf') {
        for (const component of deployed) {
          try {
            await readCfWorkerDeployDocument({ rootDir: input.baseDir, env: input.env, component });
          } catch (error) {
            notReady.push({
              component,
              reason: error instanceof Error ? error.message : String(error),
            });
          }
        }
      }
      if (previous === input.tool) {
        return { previous, current: previous, changed: false, notReady };
      }
      await saveLockFile(
        {
          ...lock,
          workerDeploy: {
            tool: input.tool,
            switchedAt: (input.now ?? new Date()).toISOString(),
          },
        },
        { path: operation.lockFilePath }
      );
      return { previous, current: input.tool, changed: true, notReady };
    }
  );
}
