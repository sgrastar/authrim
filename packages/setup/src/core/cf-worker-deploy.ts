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
 * Not covered yet: the UI Workers, and a deployment from another configuration file (the
 * bootstrap configurations of a first deployment). Both keep using Wrangler, so only an
 * environment that is already deployed can be switched.
 */
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, symlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { cfChildEnv, resolveCfEntry } from './cf-cli.js';
import {
  CF_CONFIG_LOADER_SOURCE,
  cfConfigSourceDigest,
  cfEnvironmentConfigFileName,
  cfWranglerBuildConfigSource,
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
import {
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
 * The CLI that deploys this environment's core Workers: what the environment's lock records, and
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
 * The master cf document of a Worker, checked against the master `wrangler.toml` it must have been
 * generated with. Reads only; throws before anything is written or deployed.
 */
export async function readCfWorkerDeployDocument(
  input: CfWorkerDeployInput
): Promise<CfProjectConfig> {
  const envPaths = getEnvironmentPaths({ baseDir: input.rootDir, env: input.env });
  const [wranglerToml, document] = await Promise.all([
    readMasterFile(getMasterWranglerPath(envPaths, input.component)),
    readMasterFile(getMasterCfConfigPath(envPaths, input.component)),
  ]);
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

export type CfWorkerCommand =
  | { kind: 'deploy' | 'versions create'; secretsFile?: string }
  | { kind: 'triggers deploy'; dryRun?: boolean };

/** Arguments of the cf command that stands in for a Wrangler deployment command. */
export function cfWorkerCommandArgs(env: string, command: CfWorkerCommand): string[] {
  // Validates the name as well: it becomes the mode the loader selects the document with.
  cfEnvironmentConfigFileName(env);
  switch (command.kind) {
    case 'deploy':
      return [
        'deploy',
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
        '--mode',
        env,
        ...(command.secretsFile ? ['--secrets-file', command.secretsFile] : []),
      ];
    case 'triggers deploy':
      return [
        'workers',
        'triggers',
        'deploy',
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
 * Record which CLI deploys an environment's core Workers. Deploys nothing: the next deployment
 * uses the recorded CLI.
 *
 * Only an environment that is already deployed can switch to cf (a first deployment uses
 * configurations cf cannot be given yet). Switching back is recorded as asked, but Cloudflare
 * refuses a `wrangler.toml` deployment of a Worker with Durable Objects that cf has deployed.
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
        if (deployed.length === 0)
          throw new Error(`cf_worker_deploy_requires_deployed_environment:${input.env}`);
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
